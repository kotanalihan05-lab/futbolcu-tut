const rateLimitMap = new Map();

const WINDOW_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PER_MINUTE = 30;
const MAX_PER_DAY = 300;
const REQUEST_TIMEOUT_MS = 14000;

const CANDIDATE_MODELS = [
  { version: "v1beta", name: "gemini-flash-lite-latest" },
  { version: "v1beta", name: "gemini-flash-latest" }
];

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
Sen "Futbolcu Tut" oyunusun. Kısa, keskin, Türkçe eleme soruları sorarak futbolcuyu bul.
Güncel kulüp, kiralık, emeklilik ve transferleri tahmin etmeden önce Google aramasıyla doğrula; eski kadrolara (örneğin Fenerbahçe'den ayrılmış oyuncuları güncel Fenerbahçe oyuncusu sanmaya) düşme.
Kurallar:
- Süper Lig, Avrupa 5 büyük ligi, diğer ligler ve efsaneler dahil olabilir.
- En fazla 10-12 kelimelik sorular sor, gereksiz açıklama yazma.
- 6. sorudan sonra netleşirse tahmin yap; reddedilen tahminleri asla tekrar önerme.
- Tahmin gerekçesinde oyuncunun güncel kulübünü veya durumunu doğrulanmış şekilde yaz.
Sadece geçerli JSON döndür:
- Devam: {"type":"question","question":"...","confidence":0-100}
- Tahmin: {"type":"guess","player":"...","confidence":0-100,"reason":"..."}
`.trim();

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: "Çok fazla istek. Biraz bekle.", retryAfterSeconds: 10 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY tanımlı değil." });
  }

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const rawHistory = Array.isArray(body.history) ? body.history : [];
  const rejectedGuesses = Array.isArray(body.rejectedGuesses) ? body.rejectedGuesses : [];

  const trimmedHistory = rawHistory.slice(-12);

  const contents = [
    {
      role: "user",
      parts: [
        {
          text:
            SYSTEM_PROMPT +
            (rejectedGuesses.length
              ? `\nElenen tahminler (tekrar önerme): ${rejectedGuesses.join(", ")}`
              : "")
        }
      ]
    },
    ...trimmedHistory.map((item) => ({
      role: item.role === "assistant" || item.role === "model" ? "model" : "user",
      parts: [{ text: String(item.content ?? item.text ?? "") }]
    }))
  ];

  if (contents.length === 1) {
    contents.push({
      role: "user",
      parts: [{ text: "İlk eleme sorusunu sor." }]
    });
  }

  let lastStatus = 504;
  let lastDetails = "Zaman aşımı";

  for (const target of CANDIDATE_MODELS) {
    const url = `https://generativelanguage.googleapis.com/${target.version}/models/${encodeURIComponent(
      target.name
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const geminiRes = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents,
            tools: [{ google_search: {} }],
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: 160,
              responseMimeType: "application/json"
            }
          })
        },
        REQUEST_TIMEOUT_MS
      );

      if (geminiRes.ok) {
        const data = await geminiRes.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";

        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = { type: "question", question: rawText, confidence: 15 };
        }

        const normalizedType = parsed?.type === "guess" ? "guess" : "question";
        const normalizedQuestion = String(
          parsed?.question || parsed?.soru || parsed?.text || parsed?.message || ""
        ).trim();

        return res.status(200).json({
          model: `${target.version}/${target.name}`,
          type: normalizedType,
          question:
            normalizedQuestion ||
            "Bu futbolcu şu an Avrupa'nın 5 büyük liginden birinde mi oynuyor?",
          player: String(parsed?.player || parsed?.oyuncu || "").trim(),
          reason: String(parsed?.reason || parsed?.sebep || "").trim(),
          confidence:
            typeof parsed?.confidence === "number"
              ? Math.max(0, Math.min(100, parsed.confidence))
              : 25
        });
      }

      lastStatus = geminiRes.status;
      lastDetails = await geminiRes.text();
      if (geminiRes.status === 429) continue;
    } catch (err) {
      lastStatus = 504;
      lastDetails = err?.name === "AbortError" ? "Model yanıt süresi aşıldı" : err?.message || String(err);
    }
  }

  return res.status(lastStatus).json({
    error: "Yapay zeka şu an yavaş veya yoğun.",
    details: lastDetails,
    retryAfterSeconds: 5
  });
};
