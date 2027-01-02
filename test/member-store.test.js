import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemberStore, parseMemberEntry } from '../src/member-store.js';
import { createSenderFilter, parseAllowedNumbers } from '../src/baileys-allowlist.js';
import { createMessageHandler } from '../src/baileys-media.js';
import { createAccessRequests } from '../src/access-requests.js';
import { createContactBook } from '../src/contact-book.js';

const env = { BAILEYS_AUTH_REDIS_URL: 'https://redis.example.test', BAILEYS_AUTH_REDIS_TOKEN: 'fixture',
  BAILEYS_AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') };
function fakeRedis() {
  const sets = new Map();
  const hashes = new Map();
  const command = async ([verb, key, value, extra]) => {
    const set = sets.get(key) ?? new Set(); sets.set(key, set);
    const hash = hashes.get(key) ?? new Map(); hashes.set(key, hash);
    if (verb === 'SADD') { const had = set.has(value); set.add(value); return had ? 0 : 1; }
    if (verb === 'SREM') return set.delete(value) ? 1 : 0;
    if (verb === 'SMEMBERS') return [...set];
    if (verb === 'HSET') { hash.set(value, extra); return 1; }
    if (verb === 'HDEL') return hash.delete(value) ? 1 : 0;
    if (verb === 'HGETALL') return [...hash].flat();
    throw new Error('unexpected ' + verb);
  };
  return { sets, command };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
// Sets for members plus hashes and counters for access requests.
function requestRedis() {
  const sets = new Map();
  const hashes = new Map();
  const counters = new Map();
  const command = async ([verb, key, a, b]) => {
    const set = sets.get(key) ?? new Set(); sets.set(key, set);
    const hash = hashes.get(key) ?? new Map(); hashes.set(key, hash);
    if (verb === 'SADD') { const had = set.has(a); set.add(a); return had ? 0 : 1; }
    if (verb === 'SREM') return set.delete(a) ? 1 : 0;
    if (verb === 'SMEMBERS') return [...set];
    if (verb === 'SISMEMBER') return set.has(a) ? 1 : 0;
    if (verb === 'HGET') return hash.get(a) ?? null;
    if (verb === 'HSET') { hash.set(a, b); return 1; }
    if (verb === 'HDEL') return hash.delete(a) ? 1 : 0;
    if (verb === 'HGETALL') return [...hash].flat();
    if (verb === 'INCR') { counters.set(key, (counters.get(key) ?? 0) + 1); return counters.get(key); }
    if (verb === 'EXPIRE') return 1;
    throw new Error('unexpected ' + verb);
  };
  return { command };
}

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
  assert.deepEqual(await store.summary(), { tagged: [], plain: ['…5206'] });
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
  assert.match(sent.at(-1).text, /CARA GUNA/);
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
  assert.match(sent.at(-1).text, /CARA GUNA/);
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

test('a stranger is asked for their TikTok once, the admin is notified, and .allow welcomes them', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members, requests });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'q' + (++n) }, message: { conversation: text } }] });
    await flush(); await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  const stranger = '60143049394@s.whatsapp.net';

  await say(stranger, 'hai');
  assert.equal(sent.length, 0, 'ordinary chat is not a bot request');
  await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: stranger, id: 'img1' },
    message: { imageMessage: { mimetype: 'image/jpeg' } } }] });
  await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: stranger, id: 'vid1' },
    message: { videoMessage: { mimetype: 'video/mp4' } } }] });
  await flush(); await flush();
  assert.equal(sent.length, 0, 'photos and videos from strangers get nothing');
  await say(stranger, '.menu');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, stranger);
  assert.match(sent[0].text, /Akses anda belum aktif[\s\S]*tiktok\.com\/@plushdstudio[\s\S]*username TikTok/);
  await say(stranger, 'okey');
  await say(stranger, '.menu');
  assert.equal(sent.length, 1, 'no more replies until they give a username');

  await say(stranger, 'nama.dia');
  assert.match(sent.at(-2).text, /Permintaan diterima\nTikTok: @nama\.dia/);
  assert.equal(sent.at(-2).jid, stranger);
  assert.equal(sent.at(-1).jid, owner);
  assert.match(sent.at(-1).text, /Permintaan akses\n…9394\nTikTok: @nama\.dia[\s\S]*\.allow 60143049394/);
  const before = sent.length;
  await say(stranger, 'bila boleh guna?');
  assert.equal(sent.length, before, 'silent while waiting');

  await say(owner, '.pending');
  assert.match(sent.at(-1).text, /Menunggu kelulusan \(1\)[\s\S]*@nama\.dia[\s\S]*\.allow 60143049394/);
  await say(owner, '.allow 60143049394');
  assert.equal(sent.at(-2).jid, stranger);
  assert.match(sent.at(-2).text, /Akses anda telah diaktifkan/);
  assert.match(sent.at(-1).text, /ditambah\. Dia boleh guna bot sekarang\. Mesej alu-aluan/);
  await say(owner, '.pending');
  assert.match(sent.at(-1).text, /Tiada permintaan/);
  await say(stranger, '.menu');
  assert.match(sent.at(-1).text, /CARA GUNA/);
});

test('a website message with the TikTok username notifies the admin at once; .remove rejects it', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members, requests });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'w' + (++n) }, message: { conversation: text } }] });
    await flush(); await flush();
  };
  await say('60155555555@s.whatsapp.net', 'Hai Shelby+ HD Bot, saya dah follow @plushdstudio dan nak guna bot. TikTok saya: @peminat_1');
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /Permintaan diterima\nTikTok: @peminat_1/);
  assert.equal(sent[1].jid, '60123456789@s.whatsapp.net');
  await say('60123456789@s.whatsapp.net', '.remove 60155555555');
  assert.match(sent.at(-1).text, /Permintaan …5555 ditolak/);
});

test('no access request in a chat the owner has written in from the phone', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members, requests });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  const friend = '60166666666@s.whatsapp.net';
  const deliver = async (key, text) => {
    await handler(sock, { type: 'notify', messages: [{ key, message: { conversation: text } }] });
    await flush(); await flush(); await flush();
  };
  await deliver({ remoteJid: friend, id: 'p1', fromMe: true }, 'rindu awak :)');
  await deliver({ remoteJid: friend, id: 'p2' }, 'Bot tiktok apa tu? .menu');
  await deliver({ remoteJid: friend, id: 'p3' }, '.menu');
  assert.deepEqual(sent, [], 'personal chats never get bot replies');
});

test('members show their TikTok username and can be removed by it', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members, requests });
  t.after(() => handler.stop());
  const sent = [];
  const sock = {
    sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; },
    onWhatsApp: async number => String(number).startsWith('60177777777') ? [{ exists: true, lid: '111122223333@lid' }] : []
  };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 't' + (++n) }, message: { conversation: text } }] });
    await flush(); await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  await say('60177777777@s.whatsapp.net', 'Hai Shelby+ HD Bot, saya dah follow @plushdstudio dan nak guna bot. TikTok saya: @peminat_2');
  await say(owner, '.allow 60177777777');
  assert.match(sent.at(-1).text, /…7777 \(@peminat_2\) ditambah/);
  await say(owner, '.allow 0188888888');
  await say(owner, '.allow 0199999999 @lama.user');
  await say(owner, '.members');
  const list = sent.at(-1).text;
  assert.match(list, /^👥 Ahli Shelby\+ HD Bot · 3\n\n🎵 Ada TikTok \(2\)\n1\. @lama\.user · …9999\n2\. @peminat_2 · …7777 \/ ID …3333\n\n📵 Belum ada TikTok \(1\)\n3\. …8888\n\n━/);
  await say(owner, '.allow 0188888888 @lama2');
  assert.match(sent.at(-1).text, /memang sudah ahli\. TikTok ditetapkan: @lama2/);
  await say(owner, '.remove @peminat_2');
  assert.match(sent.at(-1).text, /@peminat_2 dibuang \((…7777 \/ ID …3333|ID …3333 \/ …7777)\)/);
  await say(owner, '.remove @tiada');
  assert.match(sent.at(-1).text, /Tiada ahli dengan TikTok @tiada/);
  await say(owner, '.members');
  assert.doesNotMatch(sent.at(-1).text, /peminat_2|7777/);
});

test('.stats is for the admin and .broadcast reaches current members after a preview', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const contacts = createContactBook(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789',
    members, requests, contacts, broadcastDelay: () => 0 });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'b' + (++n) }, message: { conversation: text } }] });
    for (let i = 0; i < 6; i++) await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  const fan = '60171111111@s.whatsapp.net';
  const gone = '60172222222@s.whatsapp.net';
  await say(owner, '.allow 60171111111');
  await say(owner, '.allow 60172222222');
  await say(fan, '.menu');
  await say(gone, '.menu');
  await say(owner, '.menu');
  await say(owner, '.remove 60172222222');

  await say(fan, '.stats');
  assert.match(sent.at(-1).text, /admin sahaja/);
  await say(owner, '.stats');
  assert.match(sent.at(-1).text, /^📊 Statistik Shelby\+ HD Bot\n\n📅 Sejak bot dihidupkan[\s\S]*✅ 0 berjaya · ❌ 0 gagal[\s\S]*⚙️ Sekarang: 0 diproses · 0 menunggu\n⏳ Menunggu kelulusan: 0\n👥 Ahli: 1/);

  await say(fan, '.broadcast hai semua');
  assert.match(sent.at(-1).text, /admin sahaja/);
  await say(owner, '.broadcast ya');
  assert.match(sent.at(-1).text, /Tiada draf/);
  await say(owner, '.broadcast Bot maintenance malam ni.\nTerima kasih!');
  assert.match(sent.at(-1).text, /Pratonton \(1 ahli akan terima\):\n\n📢 Pengumuman Shelby\+ HD Bot\n\nBot maintenance malam ni\.\nTerima kasih!/);
  const before = sent.length;
  await say(owner, '.broadcast ya');
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
  const after = sent.slice(before);
  assert.ok(after.some(message => message.jid === owner && /Menghantar kepada 1 ahli/.test(message.text)));
  const announcements = after.filter(message => /^📢 Pengumuman/.test(message.text));
  assert.deepEqual(announcements.map(message => message.jid), [fan], 'only the current member, not the admin or a removed member');
  assert.match(after.at(-1).text, /✅ Pengumuman selesai: 1 dihantar\./);
  assert.equal(after.at(-1).jid, owner);
  await say(owner, '.broadcast batal');
  assert.match(sent.at(-1).text, /Tiada pengumuman untuk dibatalkan/);
});

test('a removed member is told their access has ended, by number or by TikTok username', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const contacts = createContactBook(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789',
    members, requests, contacts });
  t.after(() => { handler.stop(); delete process.env.BOT_REMOVE_NOTICE; });
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'r' + (++n) }, message: { conversation: text } }] });
    for (let i = 0; i < 6; i++) await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  await say(owner, '.allow 60173333333');
  await say(owner, '.allow 60174444444 @peminat_3');
  await say(owner, '.allow 60175555555');

  await say(owner, '.remove 60173333333');
  assert.equal(sent.at(-2).jid, '60173333333@s.whatsapp.net');
  assert.match(sent.at(-2).text, /⛔ Akses anda telah ditamatkan[\s\S]*follow TikTok @plushdstudio[\s\S]*\.menu/);
  assert.match(sent.at(-1).text, /…3333 dibuang\. Dia telah dimaklumkan\./);

  await say(owner, '.remove @peminat_3');
  assert.equal(sent.at(-2).jid, '60174444444@s.whatsapp.net');
  assert.match(sent.at(-2).text, /Akses anda telah ditamatkan/);
  assert.match(sent.at(-1).text, /@peminat_3 dibuang \(…4444\)\. Dia telah dimaklumkan\./);

  process.env.BOT_REMOVE_NOTICE = '0';
  const before = sent.length;
  await say(owner, '.remove 60175555555');
  assert.equal(sent.length, before + 1);
  assert.match(sent.at(-1).text, /…5555 dibuang\.$/);
});

test('.allow with a bare LID (no "lid:") approves the LID request instead of a fake phone number', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const requests = createAccessRequests(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789', members, requests });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'l' + (++n) }, message: { conversation: text } }] });
    for (let i = 0; i < 6; i++) await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  const fan = '143839058727099@lid';
  await members.add('143839058727099'); // what the old code stored for ".allow 143839058727099"
  await say(fan, 'Hai Shelby+ HD Bot, saya dah follow @plushdstudio dan nak guna bot. TikTok saya: @rin_10555');
  assert.match(sent.at(-1).text, /salin dan hantar:\n\.allow lid:143839058727099/);
  await say(owner, '.allow 143839058727099 @rin_10555');
  assert.equal(sent.at(-2).jid, fan);
  assert.match(sent.at(-2).text, /Akses anda telah diaktifkan/);
  assert.match(sent.at(-1).text, /LID …7099 \(@rin_10555\) ditambah\. Dia boleh guna bot sekarang/);
  await say(fan, '.menu');
  assert.match(sent.at(-1).text, /CARA GUNA/);
  await say(owner, '.members');
  assert.match(sent.at(-1).text, /@rin_10555 · ID …7099/);
  assert.doesNotMatch(sent.at(-1).text, /Belum ada TikTok/, 'the fake phone entry is gone');
  // A real Malaysian number is still a phone number.
  await say(owner, '.allow 60123450000');
  assert.match(sent.at(-1).text, /…0000 ditambah/);
});

test('.broadcast sent as a WhatsApp poll goes to members as the same poll', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const contacts = createContactBook(env, command);
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789',
    members, contacts, requests: createAccessRequests(env, command), broadcastDelay: () => 0 });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, ...message }); return { key: { id: 'x' } }; } };
  let n = 0;
  const deliver = async (from, message) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'v' + (++n) }, message }] });
    for (let i = 0; i < 6; i++) await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  const fan = '60176666666@s.whatsapp.net';
  await deliver(owner, { conversation: '.allow 60176666666' });
  await deliver(fan, { conversation: '.menu' });
  // A member's own poll is not a command.
  const before = sent.length;
  await deliver(fan, { pollCreationMessageV3: { name: 'Makan mana?', options: [{ optionName: 'A' }, { optionName: 'B' }] } });
  assert.equal(sent.length, before);

  await deliver(owner, { pollCreationMessageV3: { name: '.broadcast Puas hati dengan bot?',
    options: [{ optionName: 'Puas hati' }, { optionName: 'Kurang puas hati' }], selectableOptionsCount: 0 } });
  assert.match(sent.at(-1).text, /Pratonton Poll \(1 ahli akan terima\):\n\n📢 Puas hati dengan bot\?\n◯ Puas hati\n◯ Kurang puas hati\n\(boleh pilih lebih dari satu\)/);
  await deliver(owner, { conversation: '.broadcast ya' });
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
  const polls = sent.filter(message => message.poll);
  assert.deepEqual(polls.map(message => message.jid), [fan]);
  assert.deepEqual(polls[0].poll, { name: '📢 Puas hati dengan bot?', values: ['Puas hati', 'Kurang puas hati'], selectableCount: 0 });
  assert.match(sent.at(-1).text, /Pengumuman selesai: 1 dihantar/);
});

test('.users lists each sender with counts, size, dates and TikTok, for the admin only', async t => {
  const { command } = requestRedis();
  const members = createMemberStore(env, command);
  const records = [
    { entry: '60171234567', videos: 3, images: 1, bytes: 1_250_000_000, first: Date.UTC(2026, 11, 28, 2), last: Date.UTC(2027, 0, 2, 6, 5) },
    { entry: 'lid:143839058727099', videos: 1, images: 0, bytes: 40_000_000, first: Date.UTC(2027, 0, 1, 2), last: Date.UTC(2027, 0, 1, 2) }
  ];
  const usage = { list: async () => records, record: async () => {} };
  const handler = createMessageHandler({ log: { info() {}, warn() {}, error() {} }, allowedNumbers: '60123456789',
    members, usage, requests: createAccessRequests(env, command) });
  t.after(() => handler.stop());
  const sent = [];
  const sock = { sendMessage: async (jid, message) => { sent.push({ jid, text: message.text }); return { key: { id: 'x' } }; } };
  let n = 0;
  const say = async (from, text) => {
    await handler(sock, { type: 'notify', messages: [{ key: { remoteJid: from, id: 'u' + (++n) }, message: { conversation: text } }] });
    for (let i = 0; i < 6; i++) await flush();
  };
  const owner = '60123456789@s.whatsapp.net';
  await say(owner, '.allow 60171234567 @fan_satu');
  await say('60171234567@s.whatsapp.net', '.users');
  assert.match(sent.at(-1).text, /admin sahaja/);
  await say(owner, '.users');
  assert.equal(sent.at(-1).text, [
    '👥 Pengguna Shelby+ HD Bot · 2',
    'Jumlah: 4 video · 1 gambar · 1.29 GB',
    '',
    '1. 60171234567 · @fan_satu',
    '   3 video · 1 gambar · 1.25 GB',
    '   Pertama 28 Dis · Terakhir 2 Jan 14:05',
    '2. ID 143839058727099',
    '   1 video · 40 MB',
    '   Pertama 1 Jan · Terakhir 1 Jan 10:00'
  ].join('\n'));
});
