import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { BufferJSON } from '@whiskeysockets/baileys';
import { redisRestUrl } from './redis-rest-url.js';
import { redisCommand } from './admin/analytics.js';

const HASH_KEY = 'shelby:jobs:v1';

// Media jobs that were accepted but have not finished, kept in the auth Redis so a
// restart (deploy, crash, Render maintenance) can pick them up again. The field is a
// keyed hash of the job; the value (chat, WhatsApp message with its media keys) is
// AES-GCM encrypted with a key derived from the auth encryption key.
export function createJobJournal(env = process.env, command) {
  const endpoint = redisRestUrl(env.BAILEYS_AUTH_REDIS_URL);
  if (!endpoint || !env.BAILEYS_AUTH_REDIS_TOKEN || !env.BAILEYS_AUTH_ENCRYPTION_KEY) return;
  const secret = Buffer.from(env.BAILEYS_AUTH_ENCRYPTION_KEY.trim(), 'base64');
  const aesKey = createHash('sha256').update(secret).update('jobs-v1').digest();
  const run = command ?? redisCommand(endpoint.href, env.BAILEYS_AUTH_REDIS_TOKEN.trim());
  const field = id => createHmac('sha256', secret).update('jobs-v1\0' + id).digest('hex').slice(0, 32);
  const seal = value => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value, BufferJSON.replacer)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  };
  const open = sealed => {
    try {
      const data = Buffer.from(sealed, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', aesKey, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString(), BufferJSON.reviver);
    } catch { return undefined; }
  };
  return {
    async save(id, value) {
      await run(['HSET', HASH_KEY, field(id), seal({ ...value, id })]);
    },
    async remove(id) {
      await run(['HDEL', HASH_KEY, field(id)]);
    },
    // Every unfinished job, oldest first. Unreadable entries are dropped.
    async list() {
      const flat = await run(['HGETALL', HASH_KEY]) ?? [];
      const jobs = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const value = open(flat[i + 1]);
        if (value?.id && value.jid && value.msg) jobs.push(value);
        else await run(['HDEL', HASH_KEY, flat[i]]);
      }
      return jobs.sort((a, b) => a.at - b.at);
    }
  };
}
