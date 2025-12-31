require("dotenv").config();
const express = require("express");
const axios = require("axios");

const app = express();
app.use(express.json());

// =========================
// ENV
// =========================
const {
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  GRAPH_VERSION = "v21.0",
  PORT = 3000,
} = process.env;

// Links
const PRODUCTOS_URL = "https://www.cornercoffee.cl";
const EVENTOS_URL = "https://www.cornercoffee.cl/eventos"; // cambia cuando tengas el link final

// =========================
// Helpers
// =========================
function normalize(txt) {
  return (txt || "").toString().trim().toLowerCase();
}

function isValidEmail(email) {
  const e = (email || "").trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

// --- RUT validation (módulo 11) ---
function cleanRut(rutRaw) {
  const r = (rutRaw || "")
    .toString()
    .trim()
    .toUpperCase()
    .replace(/\./g, "")
    .replace(/\s+/g, "");

  const parts = r.split("-");
  if (parts.length === 2) {
    return {
      num: parts[0].replace(/[^\d]/g, ""),
      dv: parts[1].replace(/[^0-9K]/g, ""),
    };
  }

  const only = r.replace(/[^0-9K]/g, "");
  if (only.length < 2) return { num: "", dv: "" };

  return {
    num: only.slice(0, -1).replace(/[^\d]/g, ""),
    dv: only.slice(-1),
  };
}

function computeRutDV(numStr) {
  let sum = 0;
  let mul = 2;
  for (let i = numStr.length - 1; i >= 0; i--) {
    sum += Number(numStr[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const res = 11 - (sum % 11);
  if (res === 11) return "0";
  if (res === 10) return "K";
  return String(res);
}

function isValidRut(rutRaw) {
  const { num, dv } = cleanRut(rutRaw);
  if (!num || num.length < 7) return false;
  if (!dv || dv.length !== 1) return false;
  return dv === computeRutDV(num);
}

function formatRut(rutRaw) {
  const { num, dv } = cleanRut(rutRaw);
  if (!num || !dv) return rutRaw;

  let n = num;
  let out = "";
  while (n.length > 3) {
    out = "." + n.slice(-3) + out;
    n = n.slice(0, -3);
  }
  out = n + out;
  return `${out}-${dv}`;
}

// =========================
// Sesiones en RAM
// =========================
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

// =========================
// GET /webhook (verify Meta)
// =========================
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("✅ Webhook verificado por Meta");
    return res.status(200).send(challenge);
  }

  console.log("❌ Falló verificación webhook");
  return res.sendStatus(403);
});

// =========================
// POST /webhook (messages)
// =========================
app.post("/webhook", async (req, res) => {
  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    const msg = value?.messages?.[0];
    if (!msg) return res.sendStatus(200);

    const from = msg.from;
    const text = msg?.text?.body?.trim() || "";

    console.log("📩 Mensaje recibido:", { from, text });

    if (!text) return res.sendStatus(200);

    const raw = text;
    const t = normalize(raw);

    // Reiniciar
    if (t === "reiniciar" || t === "reset") {
      resetSession(from);
    }

    let session = getSession(from);
    let reply = "";

    // =========================
    // FLUJO
    // =========================
    if (session.step === "welcome") {
      session.step = "ask_name";
      reply =
        "Hola!! ¿Cómo estás? Bienvenido a Corner Coffee, soy Juan ☕️\n\n" +
        "¿Me puedes dar tu *nombre y apellido* para poder continuar?";
    }

    else if (session.step === "ask_name") {
      const nombre = raw.trim();
      if (nombre.length < 3) {
        reply = "¿Me indicas tu *nombre y apellido*? (Ej: Juan Pérez)";
      } else {
        session.data.nombre = nombre;
        session.step = "ask_tipo";
        reply =
          `Cuéntame ${session.data.nombre}, ¿estás acá porque buscas *EVENTO* o algún *PRODUCTO*?\n\n` +
          "Responde:\n" +
          "• *EVENTO*\n" +
          "• *PRODUCTO*";
      }
    }

    else if (session.step === "ask_tipo") {
      // ✅ PRODUCTO: manda directo a la web y termina
      if (t.includes("producto")) {
        session.data.tipo = "producto";
        reply =
          `Perfecto ${session.data.nombre} 🛒\n\n` +
          "Puedes ver y comprar nuestros productos aquí:\n" +
          `${PRODUCTOS_URL}\n\n` +
          "Si más adelante quieres cotizar un evento, escribe *EVENTO*.\n" +
          "Para comenzar de nuevo, escribe *REINICIAR*.";

        resetSession(from);
      }

      // ✅ EVENTO: pide RUT y correo antes del link
      else if (t.includes("evento")) {
        session.data.tipo = "evento";
        session.step = "ask_rut";
        reply =
          `Perfecto ${session.data.nombre} 🙌\n\n` +
          "Para cotizar el evento necesito tus datos.\n\n" +
          "Por favor envíame tu *RUT* (ej: 12.345.678-9).";
      }

      else {
        reply = "Por favor responde *EVENTO* o *PRODUCTO* 🙂";
      }
    }

    else if (session.step === "ask_rut") {
      if (!isValidRut(raw)) {
        reply =
          "Ese RUT parece incorrecto 🤔\n\n" +
          "Envíamelo nuevamente en formato:\n" +
          "Ej: *12.345.678-9*";
      } else {
        session.data.rut = formatRut(raw);
        session.step = "ask_email";
        reply = "Gracias ✅\nAhora envíame tu *correo electrónico*.";
      }
    }

    else if (session.step === "ask_email") {
      if (!isValidEmail(raw)) {
        reply =
          "Ese correo no se ve válido 🤔\n" +
          "¿Me lo envías nuevamente? (Ej: nombre@correo.com)";
      } else {
        session.data.email = raw.trim();
        session.step = "done_evento";

        reply =
          "Perfecto ✅\n\n" +
          "Aquí puedes cotizar y reservar tu evento:\n" +
          `${EVENTOS_URL}\n\n` +
          "*Tus datos:*\n" +
          `• Nombre: ${session.data.nombre}\n` +
          `• RUT: ${session.data.rut}\n` +
          `• Email: ${session.data.email}\n\n` +
          "Para comenzar de nuevo, escribe *REINICIAR*.";

        resetSession(from);
      }
    }

    else {
      reply = "Escribe *REINICIAR* para comenzar de nuevo 🙂";
    }

    // =========================
    // Enviar respuesta
    // =========================
    await axios.post(
      `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: "whatsapp",
        to: from,
        text: { body: reply },
      },
      {
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          "Content-Type": "application/json",
        },
      }
    );

    return res.sendStatus(200);
  } catch (error) {
    console.error("🔥 Error en webhook:", error?.response?.data || error.message);
    return res.sendStatus(200);
  }
});

// =========================
// Server
// =========================
app.listen(PORT, () => {
  console.log(`🚀 Servidor corriendo en http://localhost:${PORT}`);
});
