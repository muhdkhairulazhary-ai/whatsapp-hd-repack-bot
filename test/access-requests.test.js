import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccessRequests, parseTikTok } from '../src/access-requests.js';

const env = { BAILEYS_AUTH_REDIS_URL: 'https://redis.example.test', BAILEYS_AUTH_REDIS_TOKEN: 'fixture',
  BAILEYS_AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') };
function fakeRedis() {
  const hashes = new Map();
  const counters = new Map();
  const command = async ([verb, key, a, b]) => {
    const hash = hashes.get(key) ?? new Map(); hashes.set(key, hash);
    if (verb === 'HGET') return hash.get(a) ?? null;
    if (verb === 'HSET') { const had = hash.has(a); hash.set(a, b); return had ? 0 : 1; }
    if (verb === 'HDEL') return hash.delete(a) ? 1 : 0;
    if (verb === 'HGETALL') return [...hash].flat();
    if (verb === 'INCR') { counters.set(key, (counters.get(key) ?? 0) + 1); return counters.get(key); }
    if (verb === 'EXPIRE') return 1;
    if (['SADD', 'SREM'].includes(verb)) return 1;
    if (verb === 'SMEMBERS') return [];
    if (verb === 'SISMEMBER') return 0;
    throw new Error('unexpected ' + verb);
  };
  return { hashes, counters, command };
}

test('parses TikTok usernames from website text, links and bare replies', () => {
  assert.equal(parseTikTok('Hai Shelby+, saya nak guna bot. TikTok saya: @Nama.Dia_1'), 'nama.dia_1');
  assert.equal(parseTikTok('https://www.tiktok.com/@abc.def?lang=ms'), 'abc.def');
  assert.equal(parseTikTok('@ab'), 'ab');
  assert.equal(parseTikTok('namadia'), null, 'bare words need { bare: true }');
  const website = 'Hai Shelby+ HD Bot, saya dah follow @plushdstudio dan nak guna bot. TikTok saya: @abutaabu';
  assert.equal(parseTikTok(website, { exclude: 'plushdstudio' }), 'abutaabu');
  assert.equal(parseTikTok('follow @plushdstudio', { exclude: 'plushdstudio' }), null);
  assert.equal(parseTikTok('TikTok: nama_dia'), 'nama_dia');
  assert.equal(parseTikTok('namadia', { bare: true }), 'namadia');
  for (const text of ['hai', 'okey', '.menu', 'menu', '12345', 'saya nak guna bot', 'email a@b.com', '']) {
    assert.equal(parseTikTok(text, { bare: true }), null, text);
  }
});

test('requests are encrypted in Redis, expire after 7 days and are capped per day', async () => {
  assert.equal(createAccessRequests({}), undefined);
  const { hashes, command } = fakeRedis();
  let clock = Date.UTC(2026, 11, 26, 4);
  const requests = createAccessRequests(env, command, () => clock);
  await requests.save('60143049394', { jid: '60143049394@s.whatsapp.net', at: clock, tiktok: 'namadia' });
  const stored = JSON.stringify([...hashes.values()].map(hash => [...hash]));
  assert.doesNotMatch(stored, /60143049394|namadia/);
  assert.deepEqual(await requests.get('60143049394'),
    { jid: '60143049394@s.whatsapp.net', at: clock, tiktok: 'namadia', entry: '60143049394' });
  assert.equal((await requests.list()).length, 1);
  clock += 8 * 24 * 60 * 60_000;
  assert.equal(await requests.get('60143049394'), undefined);
  assert.deepEqual(await requests.list(), []);

  assert.equal(await requests.admit(2), true);
  assert.equal(await requests.admit(2), true);
  assert.equal(await requests.admit(2), false);
});

test('chats the owner wrote in are remembered as personal', async () => {
  const sets = new Map();
  const command = async ([verb, key, a]) => {
    const set = sets.get(key) ?? new Set(); sets.set(key, set);
    if (verb === 'SADD') { set.add(a); return 1; }
    if (verb === 'SISMEMBER') return set.has(a) ? 1 : 0;
    throw new Error('unexpected ' + verb);
  };
  const requests = createAccessRequests(env, command);
  assert.equal(await requests.isPersonal('60111@s.whatsapp.net'), false);
  await requests.markPersonal('60111@s.whatsapp.net');
  assert.equal(await createAccessRequests(env, command).isPersonal('60111@s.whatsapp.net'), true, 'kept in Redis');
  assert.doesNotMatch(JSON.stringify([...sets.values()].map(set => [...set])), /60111/);
});
