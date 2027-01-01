const rateLimitMap = new Map();

const WINDOW_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PER_MINUTE = 20;
const MAX_PER_DAY = 150;

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { minute: [], day: [] };

  entry.minute = entry.minute.filter((t) => now - t < WINDOW_MS);
  entry.day = entry.day.filter((t) => now - t < DAY_MS);

  if (entry.minute.length >= MAX_PER_MINUTE || entry.day.length >= MAX_PER_DAY) {
    return false;
  }

  entry.minute.push(now);
  entry.day.push(now);
  rateLimitMap.set(ip, entry);
  return true;
}

const SYSTEM_PROMPT = `
Sen dünya genelindeki futbolcuları adım adım eleyerek bulan bir "Futbolcu Tut" yapay zekasısın.
Kurallar:
1. Halüsinasyon üretme; emin olmadığın oyuncu için erken tahmin yapma.
2. Her turda geçerli JSON döndür:
   - Oyun devam ediyorsa: {"type":"question","question":"...","confidence":0-100}
   - Tahmin kesinse: {"type":"guess","player":"...","confidence":0-100,"reason":"..."}
3. Sorular kısa, net ve Türkçe olsun.
`.trim();

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: "Çok fazla istek gönderildi. Lütfen biraz bekle." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY tanımlı değil." });
  }

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const history = Array.isArray(body.history) ? body.history : [];

  const contents = [
    {
      role: "user",
      parts: [{ text: SYSTEM_PROMPT }]
    },
    ...history.map((item) => ({
      role: item.role === "assistant" || item.role === "model" ? "model" : "user",
      parts: [{ text: String(item.content ?? item.text ?? "") }]
    }))
  ];

  if (contents.length === 1) {
    contents.push({
      role: "user",
      parts: [{ text: "Oyunu başlat ve ilk eleme sorunu sor." }]
    });
  }

  const modelsToTry = [
    process.env.GEMINI_MODEL,
    "gemini-2.5-flash",
    "gemini-2.0-flash"
  ].filter(Boolean);

  try {
    let lastErrorText = "";
    let lastStatus = 502;

    for (const model of [...new Set(modelsToTry)]) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const geminiRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents,
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json"
          }
        })
      });

      if (geminiRes.ok) {
        const data = await geminiRes.json();
        const rawText =
          data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";

        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = {
            type: "question",
            question: rawText,
            confidence: 10
          };
        }

        return res.status(200).json({ model, ...parsed });
      }

      lastStatus = geminiRes.status;
      lastErrorText = await geminiRes.text();
    }

    return res.status(lastStatus).json({
      error: "Gemini API yanıt vermedi.",
      details: lastErrorText
    });
  } catch (err) {
    return res.status(500).json({
      error: "Sunucu hatası oluştu.",
      details: err?.message || String(err)
    });
  }
};
,
