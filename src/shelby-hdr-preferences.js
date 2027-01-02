import { redisRestUrl } from './redis-rest-url.js';
import { createHmac } from 'node:crypto';
import { redisCommand } from './admin/analytics.js';

// The mode for someone who never chose one. Auto keeps HDR only when it can be copied losslessly
// (fast, and 4K stays 4K) and otherwise processes the video as usual, so it suits everyone.
// BOT_HDR_DEFAULT=off restores the old default.
export function defaultHdrMode(env = process.env) {
  const mode = String(env.BOT_HDR_DEFAULT ?? '').trim().toLowerCase();
  return ['on', 'off', 'auto'].includes(mode) ? mode : 'auto';
}

// Keep preferences independent of a linked-device session ID and of the auth
// hashes. Keyed pseudonyms keep raw phone and LID addresses out of Redis keys.
export function createHdrPreferences(env = process.env, command) {
  const endpoint = redisRestUrl(env.BAILEYS_AUTH_REDIS_URL);
  if (!endpoint || !env.BAILEYS_AUTH_REDIS_TOKEN || !env.BAILEYS_AUTH_ENCRYPTION_KEY) return;
  const key = Buffer.from(env.BAILEYS_AUTH_ENCRYPTION_KEY.trim(), 'base64');
  const field = jid => 'shelby:preferences:hdr:' + createHmac('sha256', key).update('hdr-v1\0' + jid).digest('hex');
  const run = command ?? redisCommand(endpoint.href, env.BAILEYS_AUTH_REDIS_TOKEN.trim());
  return {
    // Stored values: '1' = on, 'auto' = auto, '0' = off; absent = the default (see defaultHdrMode).
    async getChoice(jid) {
      const value = await run(['GET', field(jid)]);
      const chosen = { 1: 'on', auto: 'auto', 0: 'off' }[value];
      return { mode: chosen ?? defaultHdrMode(env), chosen: Boolean(chosen) };
    },
    async getMode(jid) { return (await this.getChoice(jid)).mode; },
    async setMode(jid, mode) {
      await run(['SET', field(jid), mode === 'auto' ? 'auto' : mode === 'on' ? '1' : '0']);
    },
    async get(jid) { return await this.getMode(jid) === 'on'; },
    async set(jid, enabled) { await this.setMode(jid, enabled ? 'on' : 'off'); }
  };
}
