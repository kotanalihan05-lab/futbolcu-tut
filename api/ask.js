const MINUTE_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_MINUTE = 20;
const MAX_REQUESTS_PER_DAY = 150;
const MAX_BODY_BYTES = 120 * 1024;

const ipBuckets = globalThis.__futbolcuTutRateLimit ?? new Map();
globalThis.__futbolcuTutRateLimit = ipBuckets;

function getClientIp(req) {
  const forwardedFor = req.headers?.['x-forwarded-for'];
  if (typeof forwardedFor === 'string' && forwardedFor.length > 0) {
    return forwardedFor.split(',')[0].trim();
  }
  const realIp = req.headers?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.length > 0) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function getUtcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function checkAndConsumeQuota(ip, nowMs) {
  const dayKey = getUtcDayKey(nowMs);
  let bucket = ipBuckets.get(ip);

  if (!bucket || bucket.dayKey !== dayKey) {
    bucket = {
      dayKey,
      dayCount: 0,
      minuteWindowStart: nowMs,
      minuteCount: 0,
    };
  }

  if (nowMs - bucket.minuteWindowStart >= MINUTE_WINDOW_MS) {
    bucket.minuteWindowStart = nowMs;
    bucket.minuteCount = 0;
  }

  if (bucket.minuteCount >= MAX_REQUESTS_PER_MINUTE) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((MINUTE_WINDOW_MS - (nowMs - bucket.minuteWindowStart)) / 1000)
    );
    ipBuckets.set(ip, bucket);
    return {
      allowed: false,
      status: 429,
      retryAfterSec,
      reason: 'Dakikalık istek sınırına ulaşıldı. Lütfen kısa bir süre sonra tekrar dene.',
      remainingMinute: 0,
      remainingDay: Math.max(0, MAX_REQUESTS_PER_DAY - bucket.dayCount),
    };
  }

  if (bucket.dayCount >= MAX_REQUESTS_PER_DAY) {
    const nextMidnightUtc = Date.UTC(
      new Date(nowMs).getUTCFullYear(),
      new Date(nowMs).getUTCMonth(),
      new Date(nowMs).getUTCDate() + 1
    );
    const retryAfterSec = Math.max(60, Math.ceil((nextMidnightUtc - nowMs) / 1000));
    ipBuckets.set(ip, bucket);
    return {
      allowed: false,
      status: 429,
      retryAfterSec,
      reason: 'Günlük istek kotan doldu. Yarın tekrar deneyebilirsin.',
      remainingMinute: Math.max(0, MAX_REQUESTS_PER_MINUTE - bucket.minuteCount),
      remainingDay: 0,
    };
  }

  bucket.minuteCount += 1;
  bucket.dayCount += 1;
  ipBuckets.set(ip, bucket);

  if (ipBuckets.size > 5000) {
    for (const [key, value] of ipBuckets.entries()) {
      if (value.dayKey !== dayKey) {
        ipBuckets.delete(key);
      }
    }
  }

  return {
    allowed: true,
    remainingMinute: MAX_REQUESTS_PER_MINUTE - bucket.minuteCount,
    remainingDay: MAX_REQUESTS_PER_DAY - bucket.dayCount,
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Sadece POST isteği kabul edilir.' });
  }

  const contentLength = Number(req.headers?.['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return res.status(413).json({ error: 'İstek boyutu çok büyük.' });
  }

  const clientIp = getClientIp(req);
  const nowMs = Date.now();
  const quota = checkAndConsumeQuota(clientIp, nowMs);

  res.setHeader('X-RateLimit-Limit-Minute', String(MAX_REQUESTS_PER_MINUTE));
  res.setHeader('X-RateLimit-Remaining-Minute', String(quota.remainingMinute));
  res.setHeader('X-RateLimit-Limit-Day', String(MAX_REQUESTS_PER_DAY));
  res.setHeader('X-RateLimit-Remaining-Day', String(quota.remainingDay));

  if (!quota.allowed) {
    res.setHeader('Retry-After', String(quota.retryAfterSec));
    return res.status(quota.status).json({
      error: quota.reason,
      retryAfterSeconds: quota.retryAfterSec,
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY ortam değişkeni tanımlı değil.' });
  }

  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      }
    );

    const data = await response.json();
    return res.status(response.status).json(data);
  } catch (error) {
    return res.status(500).json({ error: 'Sunucu bağlantı hatası.' });
  }
}
