import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { redisRestUrl } from './redis-rest-url.js';
import { redisCommand } from './admin/analytics.js';

const HASH_KEY = 'shelby:usage:v1';

// Successful jobs per sender, for the admin's .users report: counts, bytes received, and first
// and last use. Kept in the auth Redis so it survives restarts and redeploys (Render's own disk
// does not). The sender (phone number or LID) is stored AES-GCM encrypted with a key derived from
// the auth encryption key; the field is a keyed hash.
export function createUsageStore(env = process.env, command, now = Date.now) {
  const endpoint = redisRestUrl(env.BAILEYS_AUTH_REDIS_URL);
  if (!endpoint || !env.BAILEYS_AUTH_REDIS_TOKEN || !env.BAILEYS_AUTH_ENCRYPTION_KEY) return;
  const secret = Buffer.from(env.BAILEYS_AUTH_ENCRYPTION_KEY.trim(), 'base64');
  const aesKey = createHash('sha256').update(secret).update('usage-v1').digest();
  const run = command ?? redisCommand(endpoint.href, env.BAILEYS_AUTH_REDIS_TOKEN.trim());
  const field = entry => createHmac('sha256', secret).update('usage-v1\0' + entry).digest('hex').slice(0, 32);
  const seal = value => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  };
  const open = sealed => {
    try {
      const data = Buffer.from(sealed, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', aesKey, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
    } catch { return undefined; }
  };
  return {
    // kind: 'video' | 'image'; bytes: size of the file the sender sent.
    async record(entry, kind, bytes = 0) {
      if (!entry) return;
      const current = open(await run(['HGET', HASH_KEY, field(entry)]) ?? '') ?? { entry, videos: 0, images: 0, bytes: 0, first: now() };
      const next = { ...current, entry, last: now(), bytes: current.bytes + (Number(bytes) || 0),
        videos: current.videos + (kind === 'video' ? 1 : 0), images: current.images + (kind === 'image' ? 1 : 0) };
      await run(['HSET', HASH_KEY, field(entry), seal(next)]);
    },
    // Every sender, most recently active first.
    async list() {
      const flat = await run(['HGETALL', HASH_KEY]) ?? [];
      const users = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const value = open(flat[i + 1]);
        if (value?.entry) users.push(value);
      }
      return users.sort((a, b) => b.last - a.last);
    }
  };
}
