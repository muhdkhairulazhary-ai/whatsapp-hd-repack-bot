import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { redisRestUrl } from './redis-rest-url.js';
import { redisCommand } from './admin/analytics.js';

const HASH_KEY = 'shelby:contacts:v1';
const KEEP_MS = 60 * 24 * 60 * 60_000;

// The chats members last wrote from, so the admin can send them an announcement.
// The member set itself only keeps hashes, so the address lives here, AES-GCM
// encrypted with a key derived from the auth encryption key. Entries not refreshed
// for 60 days are dropped.
export function createContactBook(env = process.env, command, now = Date.now) {
  const endpoint = redisRestUrl(env.BAILEYS_AUTH_REDIS_URL);
  if (!endpoint || !env.BAILEYS_AUTH_REDIS_TOKEN || !env.BAILEYS_AUTH_ENCRYPTION_KEY) return;
  const secret = Buffer.from(env.BAILEYS_AUTH_ENCRYPTION_KEY.trim(), 'base64');
  const aesKey = createHash('sha256').update(secret).update('contacts-v1').digest();
  const run = command ?? redisCommand(endpoint.href, env.BAILEYS_AUTH_REDIS_TOKEN.trim());
  const field = jid => createHmac('sha256', secret).update('contacts-v1\0' + jid).digest('hex').slice(0, 32);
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
  const touched = new Map();
  return {
    // Records a member's chat; written at most once an hour per chat.
    async touch(jid) {
      const last = touched.get(jid);
      if (last && now() - last < 60 * 60_000) return;
      touched.set(jid, now());
      if (touched.size > 4096) touched.delete(touched.keys().next().value);
      const current = open(await run(['HGET', HASH_KEY, field(jid)]) ?? '') ?? {};
      await run(['HSET', HASH_KEY, field(jid), seal({ ...current, jid, at: now() })]);
    },
    // Remembers which TikTok username belongs to a chat, so ".remove @nama" can tell them.
    async tag(jid, tiktok) {
      const current = open(await run(['HGET', HASH_KEY, field(jid)]) ?? '') ?? {};
      await run(['HSET', HASH_KEY, field(jid), seal({ ...current, jid, tiktok, at: now() })]);
      touched.set(jid, now());
    },
    async findByTikTok(tiktok) {
      return (await this.list()).filter(contact => contact.tiktok === tiktok).map(contact => contact.jid);
    },
    async list() {
      const flat = await run(['HGETALL', HASH_KEY]) ?? [];
      const contacts = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const value = open(flat[i + 1]);
        if (!value?.jid || now() - value.at > KEEP_MS) await run(['HDEL', HASH_KEY, flat[i]]);
        else contacts.push(value);
      }
      return contacts;
    }
  };
}
