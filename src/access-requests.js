import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { redisRestUrl } from './redis-rest-url.js';
import { redisCommand } from './admin/analytics.js';

const HASH_KEY = 'shelby:pending:v1';
const PERSONAL_KEY = 'shelby:personal:v1';
const DAY_KEY = 'shelby:pending:day:';
const KEEP_MS = 7 * 24 * 60 * 60_000;
// Short replies that are not usernames.
const COMMON_REPLIES = new Set(['hai', 'hello', 'helo', 'okay', 'okey', 'oke', 'menu', 'help', 'ping', 'thanks',
  'terima', 'baik', 'boleh', 'nak', 'tak', 'tidak', 'ya', 'yes', 'noted', 'done', 'dah', 'sudah', 'test', 'assalamualaikum', 'salam']);

// "@nama.dia", "TikTok saya: @nama_dia", "tiktok.com/@nama" or a bare "nama.dia".
// TikTok usernames are 2-24 letters, digits, "_" or ".".
// A bare word is only taken when { bare: true }, i.e. as the reply to our question;
// otherwise "hai" or "menu" would look like a username.
export function parseTikTok(text, { bare: allowBare = false, exclude } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const skip = String(exclude ?? '').replace(/^@/, '').toLowerCase();
  // "TikTok saya: @nama" wins over any other handle in the text (the website text also names ours).
  const labelled = /tiktok[^@\n]{0,20}:\s*@?([A-Za-z0-9_.]{2,24})/i.exec(raw);
  const candidates = [
    ...(labelled ? [labelled[1]] : []),
    ...[...raw.matchAll(/tiktok\.com\/@([A-Za-z0-9_.]{2,24})/gi)].map(match => match[1]),
    ...[...raw.matchAll(/(?:^|\s|:)@([A-Za-z0-9_.]{2,24})(?![A-Za-z0-9_.])/g)].map(match => match[1])
  ].map(name => name.toLowerCase()).filter(name => name !== skip && /[a-z0-9]/.test(name));
  if (candidates.length) return candidates[0];
  const bare = allowBare && /^([A-Za-z0-9_.]{3,24})$/.exec(raw);
  const word = bare && bare[1].toLowerCase();
  return word && word !== skip && /[a-z]/.test(word) && !raw.startsWith('.') && !COMMON_REPLIES.has(word) ? word : null;
}

function malaysiaDay(now) {
  return new Date(now + 8 * 60 * 60_000).toISOString().slice(0, 10).replace(/-/g, '');
}

// People waiting for the admin to let them in, kept in the auth Redis.
// The field is a keyed hash of the sender; the value (chat address and TikTok
// username) is AES-GCM encrypted with the auth encryption key.
export function createAccessRequests(env = process.env, command, now = Date.now) {
  const endpoint = redisRestUrl(env.BAILEYS_AUTH_REDIS_URL);
  if (!endpoint || !env.BAILEYS_AUTH_REDIS_TOKEN || !env.BAILEYS_AUTH_ENCRYPTION_KEY) return;
  const secret = Buffer.from(env.BAILEYS_AUTH_ENCRYPTION_KEY.trim(), 'base64');
  const aesKey = createHash('sha256').update(secret).update('pending-v1').digest();
  const run = command ?? redisCommand(endpoint.href, env.BAILEYS_AUTH_REDIS_TOKEN.trim());
  const field = entry => createHmac('sha256', secret).update('pending-v1\0' + entry).digest('hex').slice(0, 32);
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

  async function get(entry) {
    const value = open(await run(['HGET', HASH_KEY, field(entry)]) ?? '');
    if (!value) return undefined;
    if (now() - value.at > KEEP_MS) {
      await run(['HDEL', HASH_KEY, field(entry)]);
      return undefined;
    }
    return value;
  }

  const personalField = jid => createHmac('sha256', secret).update('personal-v1\0' + jid).digest('hex').slice(0, 32);
  const personal = new Set();
  return {
    get,
    // Chats the account owner has written in from the phone. The bot never sends
    // access requests there, because the same number is used for personal chats.
    async markPersonal(jid) {
      const id = personalField(jid);
      if (personal.has(id)) return;
      personal.add(id);
      await run(['SADD', PERSONAL_KEY, id]);
    },
    async isPersonal(jid) {
      const id = personalField(jid);
      if (personal.has(id)) return true;
      const found = Number(await run(['SISMEMBER', PERSONAL_KEY, id])) === 1;
      if (found) personal.add(id);
      return found;
    },
    async save(entry, value) {
      await run(['HSET', HASH_KEY, field(entry), seal({ ...value, entry })]);
    },
    async remove(entry) {
      return Number(await run(['HDEL', HASH_KEY, field(entry)])) > 0;
    },
    // Counts a new request against today's limit (Malaysia time). False once the limit is reached.
    async admit(limit) {
      const key = DAY_KEY + malaysiaDay(now());
      const count = Number(await run(['INCR', key]));
      if (count === 1) await run(['EXPIRE', key, String(2 * 24 * 60 * 60)]);
      return count <= limit;
    },
    async list() {
      const flat = await run(['HGETALL', HASH_KEY]) ?? [];
      const items = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const value = open(flat[i + 1]);
        if (!value || now() - value.at > KEEP_MS) {
          await run(['HDEL', HASH_KEY, flat[i]]);
          continue;
        }
        items.push(value);
      }
      return items.sort((a, b) => a.at - b.at);
    }
  };
}
