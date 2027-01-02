import test from 'node:test';
import assert from 'node:assert/strict';
import { createUsageStore } from '../src/usage-store.js';

const env = { BAILEYS_AUTH_REDIS_URL: 'https://redis.example.test', BAILEYS_AUTH_REDIS_TOKEN: 'fixture',
  BAILEYS_AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64') };

test('usage is counted per sender, encrypted at rest, newest first', async () => {
  assert.equal(createUsageStore({}), undefined);
  const hash = new Map();
  const command = async ([verb, , field, value]) => {
    if (verb === 'HGET') return hash.get(field) ?? null;
    if (verb === 'HSET') { hash.set(field, value); return 1; }
    if (verb === 'HGETALL') return [...hash].flat();
    throw new Error('unexpected ' + verb);
  };
  let clock = 1_000;
  const usage = createUsageStore(env, command, () => clock);
  await usage.record('60123456789', 'video', 50_000_000);
  clock = 2_000;
  await usage.record('lid:143839058727099', 'image', 3_000_000);
  clock = 3_000;
  await usage.record('60123456789', 'video', 25_000_000);
  await usage.record(undefined, 'video', 1);
  assert.doesNotMatch(JSON.stringify([...hash]), /60123456789|143839058727099/);
  assert.deepEqual(await usage.list(), [
    { entry: '60123456789', videos: 2, images: 0, bytes: 75_000_000, first: 1_000, last: 3_000 },
    { entry: 'lid:143839058727099', videos: 0, images: 1, bytes: 3_000_000, first: 2_000, last: 2_000 }
  ]);
});
