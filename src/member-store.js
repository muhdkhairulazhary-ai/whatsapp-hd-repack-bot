import { createHmac } from 'node:crypto';
import { redisRestUrl } from './redis-rest-url.js';
import { redisCommand } from './admin/analytics.js';

const SET_KEY = 'shelby:members:v1';
// TikTok username per stored member value (the value already hides the number).
const TIKTOK_KEY = 'shelby:members:tiktok:v1';

// Normalises what an admin types after .allow/.remove: "+60 12-345 6789",
// "0123456789" (local, given the default country code) or "lid:123...".
// Returns "60123456789" or "lid:123..." or null.
export function parseMemberEntry(value, countryCode = process.env.BOT_DEFAULT_COUNTRY_CODE || '60') {
  const raw = String(value ?? '').trim();
  if (/^lid:/i.test(raw)) {
    const digits = raw.slice(4).replace(/\D/g, '');
    return digits.length >= 6 && digits.length <= 20 ? `lid:${digits}` : null;
  }
  let digits = raw.replace(/\D/g, '');
  if (/^0\d/.test(digits) && /^\d{1,4}$/.test(countryCode)) digits = countryCode + digits.slice(1);
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

// Members added from WhatsApp, kept in the same Redis as the auth state.
// Redis holds a keyed hash of each entry plus its last 4 digits (for .members),
// never the full number or LID. Returns undefined when Redis is not configured.
export function createMemberStore(env = process.env, command) {
  const endpoint = redisRestUrl(env.BAILEYS_AUTH_REDIS_URL);
  if (!endpoint || !env.BAILEYS_AUTH_REDIS_TOKEN || !env.BAILEYS_AUTH_ENCRYPTION_KEY) return;
  const key = Buffer.from(env.BAILEYS_AUTH_ENCRYPTION_KEY.trim(), 'base64');
  const run = command ?? redisCommand(endpoint.href, env.BAILEYS_AUTH_REDIS_TOKEN.trim());
  const member = entry => createHmac('sha256', key).update('member-v1\0' + entry).digest('hex').slice(0, 32) +
    ':' + (entry.startsWith('lid:') ? 'lid' : 'pn') + ':' + entry.replace(/\D/g, '').slice(-4);
  let cache;
  let cachedAt = 0;
  async function list() {
    if (!cache || Date.now() - cachedAt > 30_000) {
      cache = new Set(await run(['SMEMBERS', SET_KEY]) ?? []);
      cachedAt = Date.now();
    }
    return cache;
  }
  return {
    async has(entry) {
      if (!entry) return false;
      try { return (await list()).has(member(entry)); } catch { return false; }
    },
    async add(entry) {
      const added = await run(['SADD', SET_KEY, member(entry)]);
      cache = undefined;
      return Number(added) > 0;
    },
    async remove(entry) {
      const removed = await run(['SREM', SET_KEY, member(entry)]);
      await run(['HDEL', TIKTOK_KEY, member(entry)]);
      cache = undefined;
      return Number(removed) > 0;
    },
    async tiktokOf(entry) {
      return (await run(['HGET', TIKTOK_KEY, member(entry)])) || undefined;
    },
    async setTikTok(entry, tiktok) {
      await run(['HSET', TIKTOK_KEY, member(entry), tiktok]);
    },
    // Removes every stored entry (phone and LID) tagged with this TikTok username.
    async removeByTikTok(tiktok) {
      const tags = await run(['HGETALL', TIKTOK_KEY]) ?? [];
      const shown = [];
      for (let i = 0; i + 1 < tags.length; i += 2) {
        if (tags[i + 1] !== tiktok) continue;
        await run(['SREM', SET_KEY, tags[i]]);
        await run(['HDEL', TIKTOK_KEY, tags[i]]);
        const [, kind, last4] = tags[i].split(':');
        shown.push(kind === 'lid' ? `ID …${last4}` : `…${last4}`);
      }
      cache = undefined;
      return shown;
    },
    // Members grouped for display: those with a TikTok username (their phone and LID
    // entries together), then the rest, phone numbers before LIDs.
    async summary() {
      cache = undefined;
      const tags = new Map();
      const flat = await run(['HGETALL', TIKTOK_KEY]) ?? [];
      for (let i = 0; i + 1 < flat.length; i += 2) tags.set(flat[i], flat[i + 1]);
      const label = value => {
        const [, kind, last4] = value.split(':');
        return kind === 'lid' ? `ID …${last4}` : `…${last4}`;
      };
      const byKind = (a, b) => a.startsWith('ID') - b.startsWith('ID') || a.localeCompare(b);
      const grouped = new Map();
      const plain = [];
      for (const value of await list()) {
        const tiktok = tags.get(value);
        if (!tiktok) plain.push(label(value));
        else grouped.set(tiktok, [...(grouped.get(tiktok) ?? []), label(value)]);
      }
      return {
        tagged: [...grouped].map(([tiktok, labels]) => ({ tiktok, labels: labels.sort(byKind) }))
          .sort((a, b) => a.tiktok.localeCompare(b.tiktok)),
        plain: plain.sort(byKind)
      };
    }
  };
}
