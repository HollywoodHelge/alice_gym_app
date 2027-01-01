import crypto from 'node:crypto';

const CODE_RE = /^[a-z0-9][a-z0-9_-]{3,47}$/;
const MAX_PAYLOAD_BYTES = 250000;

function getRedisConfig() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '').trim();
  return { url, token, configured: Boolean(url && token) };
}

async function redisCommand(cfg, commandArray) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commandArray),
    signal: AbortSignal.timeout(6500)
  });
  if (!res.ok) {
    throw new Error(`Upstash HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data && data.error) {
    throw new Error(String(data.error));
  }
  return data ? data.result : null;
}

function normalizeCode(raw) {
  return String(raw || '').trim().toLowerCase();
}

function redisKeyForCode(code) {
  const hash = crypto.createHash('sha256').update(`alice_recomp_v2:${code}`).digest('hex').slice(0, 32);
  return `alicegym:v1:${hash}`;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const cfg = getRedisConfig();
  if (!cfg.configured) {
    return res.status(503).json({
      ok: false,
      configured: false,
      error: 'Upstash Redis ist in Vercel noch nicht verknüpft (Storage → Upstash Redis verbinden).'
    });
  }

  if (req.method === 'GET') {
    const code = normalizeCode(req.query?.code);
    if (!CODE_RE.test(code)) {
      return res.status(400).json({ ok: false, error: 'Ungültiger Sync-Code (4–48 Zeichen: a–z, 0–9, - oder _).' });
    }
    try {
      const raw = await redisCommand(cfg, ['GET', redisKeyForCode(code)]);
      if (!raw) {
        return res.status(200).json({ ok: true, configured: true, found: false, state: null });
      }
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return res.status(200).json({
        ok: true,
        configured: true,
        found: true,
        updatedAt: Number(parsed?.updatedAt) || 0,
        state: parsed
      });
    } catch (err) {
      return res.status(502).json({ ok: false, configured: true, error: 'Cloud-Abruf fehlgeschlagen.' });
    }
  }

  // POST: Save state with server-side timestamp conflict guard
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, error: 'Ungültiger Request-Body.' });
  }

  const code = normalizeCode(body.code);
  if (!CODE_RE.test(code)) {
    return res.status(400).json({ ok: false, error: 'Ungültiger Sync-Code (4–48 Zeichen: a–z, 0–9, - oder _).' });
  }

  const incomingState = body.state;
  const force = Boolean(body.force);
  if (!incomingState || typeof incomingState !== 'object' || !incomingState.weights || !incomingState.setsDone) {
    return res.status(400).json({ ok: false, error: 'Ungültige Trainingsdaten.' });
  }

  const incomingUpdatedAt = Number(incomingState.updatedAt) || 0;
  if (incomingUpdatedAt <= 0 && !force) {
    return res.status(400).json({ ok: false, error: 'Leerer Anfangsstand wird nicht über die Cloud geschrieben.' });
  }

  const key = redisKeyForCode(code);
  try {
    if (!force) {
      const existingRaw = await redisCommand(cfg, ['GET', key]);
      if (existingRaw) {
        const existing = typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw;
        const remoteUpdatedAt = Number(existing?.updatedAt) || 0;
        if (remoteUpdatedAt > incomingUpdatedAt) {
          return res.status(409).json({
            ok: false,
            conflict: true,
            updatedAt: remoteUpdatedAt,
            state: existing
          });
        }
      }
    }

    const toStore = {
      ...incomingState,
      updatedAt: incomingUpdatedAt > 0 ? incomingUpdatedAt : Date.now(),
      serverSyncedAt: Date.now()
    };
    const serialized = JSON.stringify(toStore);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({ ok: false, error: 'Payload zu groß.' });
    }

    await redisCommand(cfg, ['SET', key, serialized]);
    return res.status(200).json({
      ok: true,
      configured: true,
      updatedAt: toStore.updatedAt,
      serverSyncedAt: toStore.serverSyncedAt
    });
  } catch (err) {
    return res.status(502).json({ ok: false, configured: true, error: 'Speichern in Cloud fehlgeschlagen.' });
  }
}
