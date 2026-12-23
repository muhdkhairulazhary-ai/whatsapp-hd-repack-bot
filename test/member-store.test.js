import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemberStore, parseMemberEntry } from '../src/member-store.js';
import { createSenderFilter, parseAllowedNumbers } from '../src/baileys-allowlist.js';
import { createMessageHandler } from '../src/baileys-media.js';

const env = { BAILEYS_AUTH_REDIS_URL: 'https://redis.example.test', BAILEYS_AUTH_REDIS_TOKEN: 'fixture',
  BAILEYS_AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') };
function fakeRedis() {
  const sets = new Map();
  const command = async ([verb, key, value]) => {
    const set = sets.get(key) ?? new Set(); sets.set(key, set);
    if (verb === 'SADD') { const had = set.has(value); set.add(value); return had ? 0 : 1; }
    if (verb === 'SREM') return set.delete(value) ? 1 : 0;
    if (verb === 'SMEMBERS') return [...set];
    throw new Error('unexpected ' + verb);
  };
  return { sets, command };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('parses numbers, local numbers and LIDs', () => {
  assert.equal(parseMemberEntry('+60 12-345 6789'), '60123456789');
  assert.equal(parseMemberEntry('01160655206', '60'), '601160655206');
  assert.equal(parseMemberEntry('lid:95722607251683'), 'lid:95722607251683');
  for (const bad of ['', 'abc', '123', 'lid:12']) assert.equal(parseMemberEntry(bad), null, bad);
});

test('store is off without Redis and keeps no full number in Redis', async () => {
  assert.equal(createMemberStore({}), undefined);
  const { sets, command } = fakeRedis();
  const store = createMemberStore(env, command);
  assert.equal(await store.add('601160655206'), true);
  assert.equal(await store.add('601160655206'), false);
  assert.equal(await store.has('601160655206'), true);
  assert.equal(await store.has('60199999999'), false);
  assert.doesNotMatch(JSON.stringify([...sets.values()].map(s => [...s])), /601160655206/);
  assert.deepEqual(await store.summary(), ['…5206']);
  assert.equal(await store.remove('601160655206'), true);
  assert.equal(await store.has('601160655206'), false);
});

test('members are allowed but only env numbers are owners', async () => {
  const { command } = fakeRedis();
  const store = createMemberStore(env, command);
  await store.add('60111111111');
  const filter = createSenderFilter(parseAllowedNumbers('60123456789'), store);
  assert.equal(await filter({}, {}, '60111111111@s.whatsapp.net'), true);
  assert.equal(await filter.isOwner({}, {}, '60111111111@s.whatsapp.net'), false);
  assert.equal(await filter.isOwner({}, {}, '60123456789@s.whatsapp.net'), true);
  assert.equal(await filter({}, {}, '60122222222@s.whatsapp.net'), false);
});

test('owner adds a member with .allow, .allow last and removes with .remove', async t => {
  const { command } = fakeRedis();
  const members = createMemberStore(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'm' + (++n) }, message: { conversation: text } }] });
    await flush(); await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  const friend = '601160655206@s.whatsapp.net';

  await say(friend, '.menu');
  assert.equal(sent.length, 0, 'strangers get no reply');
  await say(friend, '.allow 60199999999');
  assert.equal(sent.length, 0, 'strangers cannot use admin commands');

  await say(owner, '.allow last');
  assert.match(sent.at(-1).text, /…5206 ditambah\. Dia boleh guna bot sekarang\. Mesej alu-aluan telah dihantar/);
  const welcome = sent.at(-2);
  assert.equal(welcome.jid, friend, 'the welcome goes to the chat they wrote from');
  assert.match(welcome.text, /Akses anda telah diaktifkan/);
  await say(friend, '.menu');
  assert.equal(sent.at(-1).jid, friend);
  assert.match(sent.at(-1).text, /MAIN MENU/);
  await say(friend, '.allow 60188888888');
  assert.match(sent.at(-1).text, /admin sahaja/);

  await say(owner, '.members');
  assert.match(sent.at(-1).text, /…5206/);
  await say(owner, '.remove 01160655206');
  assert.match(sent.at(-1).text, /dibuang/);
  const before = sent.length;
  await say(friend, '.menu');
  assert.equal(sent.length, before);
});

test('.allow with a phone number also stores the LID WhatsApp reports for it', async t => {
  const { command } = fakeRedis();
  const members = createMemberStore(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members });
  t.after(() => handler.stop());
  const sent = [];
  const sock = {
    sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; },
    onWhatsApp: async jid => [{ jid, exists: true, lid: '95722607251683@lid' }]
  };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'l' + (++n) }, message: { conversation: text } }] });
    await flush(); await flush();
  };
  await say('60123456789@s.whatsapp.net', '.allow 01160655206');
  assert.match(sent.at(-1).text, /ditambah\. Dia boleh guna bot sekarang/);
  assert.equal(sent.at(-2).jid, '95722607251683@lid', 'the welcome uses the LID WhatsApp reported');
  assert.match(sent.at(-2).text, /Akses anda telah diaktifkan/);
  await say('95722607251683@lid', '.menu');
  assert.equal(sent.at(-1).jid, '95722607251683@lid');
  assert.match(sent.at(-1).text, /MAIN MENU/);
  await say('60123456789@s.whatsapp.net', '.remove 01160655206');
  const before = sent.length;
  await say('95722607251683@lid', '.menu');
  assert.equal(sent.length, before, 'removing the number removes its LID too');
});

test('BOT_ALLOW_WELCOME=0 adds the member without messaging them', async t => {
  const { command } = fakeRedis();
  const members = createMemberStore(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members });
  t.after(() => { handler.stop(); delete process.env.BOT_ALLOW_WELCOME; });
  process.env.BOT_ALLOW_WELCOME = '0';
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: '60123456789@s.whatsapp.net', id: 'w1' },
    message: { conversation: '.allow 60177777777' } }] });
  await flush(); await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '60123456789@s.whatsapp.net');
  assert.doesNotMatch(sent[0].text, /alu-aluan/);
});
