require("dotenv").config();
const express = require("express");
const axios = require("axios");
const OpenAI = require("openai");

const app = express();
app.use(express.json());

// ================== OPENAI (IA) ==================
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

// ================== SESIONES EN RAM ==================
const sessions = new Map();

function getSession(from) {
  if (!sessions.has(from)) {
    sessions.set(from, {
      step: "welcome",
      data: {
        nombre: "",
        tipo: "", // "producto" | "evento"
        rut: "",
        email: "",
      },
    });
  }
  return sessions.get(from);
}

function resetSession(from) {
  sessions.delete(from);
}

// ================== ENV ==================
const {
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  GRAPH_VERSION = "v21.0",
  PORT = 3000,
} = process.env;

if (!VERIFY_TOKEN || !WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
  console.warn(
    "⚠️ Falta configurar variables en .env (VERIFY_TOKEN / WHATSAPP_TOKEN / PHONE_NUMBER_ID)."
  );
}

// ================== UTILIDADES ==================
function normalizeText(s = "") {
  return s.trim().toLowerCase();
}

function isValidEmail(email = "") {
  const e = email.trim();
  // simple y efectivo para intake
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

function cleanRut(rut = "") {
  return rut.replace(/\./g, "").replace(/\s/g, "").toUpperCase();
}

function rutToParts(rut = "") {
  const r = cleanRut(rut);
  const match = r.match(/^(\d{7,8})-?([0-9K])$/);
  if (!match) return null;
  return { body: match[1], dv: match[2] };
}

function computeRutDV(bodyDigits) {
  let sum = 0;
  let mul = 2;
  for (let i = bodyDigits.length - 1; i >= 0; i--) {
    sum += parseInt(bodyDigits[i], 10) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const mod = 11 - (sum % 11);
  if (mod === 11) return "0";
  if (mod === 10) return "K";
  return String(mod);
}

function isValidRut(rut = "") {
  const parts = rutToParts(rut);
  if (!parts) return false;
  const dvExpected = computeRutDV(parts.body);
  return dvExpected === parts.dv;
}

function formatRut(rut = "") {
  const parts = rutToParts(rut);
  if (!parts) return rut;
  return `${parts.body}-${parts.dv}`;
}

// Precios (80+)
function preciosTexto() {
  // Valores de tu imagen (sin IVA)
  const tabla = {
    "Solo Café": { "2h": 370000, "3h": 500000, "4h": 630000, "5h": 740000 },
    "Martini y Carajillo": {
      "2h": 550000,
      "3h": 750000,
      "4h": 935000,
      "5h": 1100000,
    },
    Ambos: { "2h": 710000, "3h": 960000, "4h": 1200000, "5h": 1420000 },
  };

  const fmt = (n) => n.toLocaleString("es-CL");
  const lines = [];

  lines.push("📌 *Valores referencia (80+ personas) — SIN IVA*");
  lines.push("");
  for (const [serv, hs] of Object.entries(tabla)) {
    lines.push(`*${serv}*`);
    lines.push(
      `• 2 horas: $${fmt(hs["2h"])}\n• 3 horas: $${fmt(hs["3h"])}\n• 4 horas: $${fmt(
        hs["4h"]
      )}\n• 5 horas: $${fmt(hs["5h"])}`
    );
    lines.push("");
  }

  lines.push("🧮 *Eventos < 80 personas:* se calcula al *60%* del valor de la tabla.");
  lines.push("🧾 *Importante:* estos valores son *sin IVA* (luego se suma IVA) y además *viáticos*.");
  lines.push("");
  lines.push("Capacidad aprox. *75 por hora* (mínimo 2 horas).");
  lines.push("Personal:");
  lines.push("• Solo Café: 1 barista");
  lines.push("• Martini y Carajillo: 2 baristas");
  lines.push("• Ambos: 3 baristas");

  return lines.join("\n");
}

// ================== WHATSAPP SEND ==================
async function sendWhatsAppText(to, body) {
  await axios.post(
    `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: "whatsapp",
      to,
      text: { body },
    },
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    }
  );
}

// ================== IA FALLBACK ==================
async function aiFallbackReply({ userText, session }) {
  // Si no hay API key, no rompas: devuelve un mensaje simple
  if (!process.env.OPENAI_API_KEY) {
    return "Entiendo. Para continuar, por favor responde lo que te pedí en el mensaje anterior 🙂 (o escribe *REINICIAR*). Si necesitas más info, la puedes ver en la web: https://www.cornercoffee.cl";
  }

  const systemStyle =
    "Eres Juan, asistente de Corner Coffee. Hablas español correcto, directo y amable. Mantienes mensajes cortos. No inventes datos. Si falta información, pide SOLO lo necesario.";

  const businessRules = `
Reglas del flujo:
- El bot está en uno de estos pasos: welcome, ask_name, ask_tipo, ask_rut, ask_email, done.
- Si el usuario se sale del flujo, ayúdale a volver al paso actual con una instrucción clara.
- Si el usuario pregunta por precios, entrega la tabla de referencia (80+ personas) y regla <80 = 60%, e indica que es sin IVA + viáticos.
- Si el usuario escribe "reiniciar" o "reset", debe reiniciar.
- Links:
  - Productos: https://www.cornercoffee.cl
  - Eventos: (si aún no tienes landing, usa) https://www.cornercoffee.cl
  - Si no sabes algo o la información no está disponible, indica amablemente que puede revisarlo en la web: https://www.cornercoffee.cl
`;

  const stepHint = `Paso actual: ${session.step}. Nombre: ${session.data.nombre || "(no informado)"}. Tipo: ${
    session.data.tipo || "(no informado)"
  }.`;

  // Responses API (SDK oficial)
  const response = await openai.responses.create({
    model: "gpt-5", // puedes cambiar a "gpt-5.2" si lo estás usando
    reasoning: { effort: "low" },
    instructions: `${systemStyle}\n\n${businessRules}\n\n${stepHint}`,
    input: userText,
  });

  const out = (response.output_text || "").trim();
  return out || "Para continuar, responde lo que te pregunté arriba 🙂";
}

// ================== WEBHOOK VERIFY (GET) ==================
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("✅ Webhook verificado por Meta");
    return res.status(200).send(challenge);
  }

  console.log("❌ Falló verificación webhook", { mode, token });
  return res.sendStatus(403);
});

// ================== WEBHOOK RECEIVE (POST) ==================
app.post("/webhook", async (req, res) => {
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    const msg = value?.messages?.[0];
    if (!msg) return res.sendStatus(200);

    const from = msg.from;
    const text = msg?.text?.body?.trim() || "";
    const raw = text || "";
    const t = normalizeText(raw);

    console.log("📩 Mensaje recibido:", { from, text: raw });

    // Responder rápido a Meta
    res.sendStatus(200);

    // Reinicio
    if (t === "reset" || t === "reiniciar") {
      resetSession(from);
      await sendWhatsAppText(
        from,
        "Listo ✅ Reiniciado. \n\nHola!! ¿Cómo estás? Bienvenido a Corner Coffee, soy Juan!\n\nMe puedes dar tu *nombre y apellido* para poder continuar?"
      );
      return;
    }

    const session = getSession(from);

    // PRECIOS en cualquier momento
    if (t.includes("precio") || t.includes("valores") || t === "precios") {
      await sendWhatsAppText(from, preciosTexto());
      // no cambiamos el paso
      return;
    }

    let reply = "";
    const productosUrl = "https://www.cornercoffee.cl";
    const eventosUrl = "https://www.cornercoffee.cl"; // cámbialo si tienes URL específica de eventos

    // ================== FLUJO PRINCIPAL ==================
    if (session.step === "welcome") {
        // Priorizar IA: responde primero como persona y luego continúa con el flujo estructurado
      if (raw) {
        const ai = await aiFallbackReply({ userText: raw, session });
        if (ai) {
          await sendWhatsAppText(from, ai);
        }
      }

      session.step = "ask_name";
      reply =
        "Hola!! ¿Cómo estás? Bienvenido a Corner Coffee, soy Juan!\n\n" +
        "Me puedes dar tu *nombre y apellido* para poder continuar?";
      await sendWhatsAppText(from, reply);
      return;
    }

    if (session.step === "ask_name") {
      // Si mandan cualquier cosa razonable, lo tomamos como nombre
      session.data.nombre = raw.trim();
      session.step = "ask_tipo";
      reply =
        `Cuéntame ${session.data.nombre}, ¿estás acá porque buscas un *EVENTO* o algún *PRODUCTO*?\n\n` +
        "Responde con una palabra:\n" +
        "• *EVENTO*\n" +
        "• *PRODUCTO*";
      await sendWhatsAppText(from, reply);
      return;
    }

    if (session.step === "ask_tipo") {
      if (t.includes("producto")) {
        session.data.tipo = "producto";
        session.step = "ask_rut";
        reply =
          "Perfecto.\n\n" +
          "Antes de mandarte el link, necesito tu *RUT* (ej: 12.345.678-9).";
        await sendWhatsAppText(from, reply);
        return;
      }

      if (t.includes("evento")) {
        session.data.tipo = "evento";
        session.step = "ask_rut";
        reply =
          "Perfecto.\n\n" +
          "Antes de mandarte el link, necesito tu *RUT* (ej: 12.345.678-9).";
        await sendWhatsAppText(from, reply);
        return;
      }

      // IA fallback si responde algo raro
      const ai = await aiFallbackReply({ userText: raw, session });
      await sendWhatsAppText(from, ai);
      return;
    }

    if (session.step === "ask_rut") {
      if (!isValidRut(raw)) {
        reply =
          "Ese RUT parece incorrecto.\n\n" +
          "Por favor envíamelo así: *12.345.678-9* (con guion y dígito verificador).";
        await sendWhatsAppText(from, reply);
        return;
      }

      session.data.rut = formatRut(raw);
      session.step = "ask_email";
      reply = "Gracias. Ahora indícame tu *correo electrónico*.";
      await sendWhatsAppText(from, reply);
      return;
    }

    if (session.step === "ask_email") {
      if (!isValidEmail(raw)) {
        reply =
          "Ese correo no se ve válido.\n\n" +
          "Por favor envíamelo en formato: *nombre@dominio.com*";
        await sendWhatsAppText(from, reply);
        return;
      }

      session.data.email = raw.trim();
      session.step = "done";

      if (session.data.tipo === "producto") {
        // 1) Confirmación breve
        await sendWhatsAppText(
          from,
          `Listo ✅\n\nNombre: ${session.data.nombre}\nRUT: ${session.data.rut}\nEmail: ${session.data.email}`
        );

        // 2) Link productos
        await sendWhatsAppText(
          from,
          `Aquí puedes ver y comprar productos:\n${productosUrl}\n\nSi luego quieres cotizar un evento, escribe *EVENTO*.\nPara empezar de nuevo: *REINICIAR*.`
        );
        return;
      }

      // evento
      await sendWhatsAppText(
        from,
        `Listo ✅\n\nNombre: ${session.data.nombre}\nRUT: ${session.data.rut}\nEmail: ${session.data.email}`
      );

      // Link eventos + precios referencia
      await sendWhatsAppText(
        from,
        `Para avanzar con eventos, revisa aquí:\n${eventosUrl}\n\nSi quieres, también puedo enviarte precios referencia escribiendo *PRECIOS*.\nPara empezar de nuevo: *REINICIAR*.`
      );

      return;
    }

    // done o cualquier otro estado
    // IA fallback (por si preguntan cosas después de terminar)
    const ai = await aiFallbackReply({ userText: raw, session });
    await sendWhatsAppText(from, ai);
  } catch (error) {
    console.error("🔥 Error en webhook:", error?.response?.data || error.message);
    // Siempre 200 hacia Meta (ya respondimos), pero logueamos aquí
  }
});

// ================== START ==================
app.listen(PORT, () => {
  console.log(`🚀 Servidor corriendo en http://localhost:${PORT}`);
});
