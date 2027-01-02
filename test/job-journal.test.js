import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createJobJournal } from '../src/job-journal.js';
import { createMessageHandler } from '../src/baileys-media.js';

const run = promisify(execFile);
const env = { BAILEYS_AUTH_REDIS_URL: 'https://redis.example.test', BAILEYS_AUTH_REDIS_TOKEN: 'fixture',
  BAILEYS_AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64') };

function memoryJournal(initial = []) {
  const records = new Map(initial.map(record => [record.id, record]));
  return {
    records,
    saves: [],
    async save(id, value) { this.saves.push(id); records.set(id, structuredClone(value)); },
    async remove(id) { records.delete(id); },
    async list() { return [...records.values()].sort((a, b) => a.at - b.at); }
  };
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wa-journal-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.mp4');
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x568:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=1000', '-t', '0.25', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', file]);
  return { dir, bytes: await readFile(file) };
}

test('the journal encrypts jobs, keeps media keys as bytes, and drops unreadable entries', async () => {
  assert.equal(createJobJournal({}), undefined);
  const hash = new Map();
  const command = async ([verb, , field, value]) => {
    if (verb === 'HSET') { hash.set(field, value); return 1; }
    if (verb === 'HDEL') return hash.delete(field) ? 1 : 0;
    if (verb === 'HGETALL') return [...hash].flat();
    throw new Error('unexpected ' + verb);
  };
  const journal = createJobJournal(env, command);
  const mediaKey = Buffer.from([1, 2, 3, 250]);
  await journal.save('60111@s.whatsapp.net:ABC', { jid: '60111@s.whatsapp.net', kind: 'video', at: 5, resumes: 0,
    msg: { key: { id: 'ABC', remoteJid: '60111@s.whatsapp.net' }, message: { videoMessage: { mediaKey } } } });
  assert.doesNotMatch(JSON.stringify([...hash]), /60111|ABC/);
  hash.set('junk', 'not-encrypted');
  const [job] = await journal.list();
  assert.equal(job.id, '60111@s.whatsapp.net:ABC');
  assert.ok(Buffer.isBuffer(job.msg.message.videoMessage.mediaKey));
  assert.deepEqual([...job.msg.message.videoMessage.mediaKey], [1, 2, 3, 250]);
  assert.equal(hash.has('junk'), false);
  await journal.remove(job.id);
  assert.deepEqual(await journal.list(), []);
});

test('a finished job leaves the journal; a restart resumes unfinished ones and gives up on repeats', async t => {
  const { dir, bytes } = await fixture(t);
  const member = '60123456789@s.whatsapp.net';
  const video = id => ({ key: { remoteJid: member, id }, message: { videoMessage: { fileLength: bytes.length, mimetype: 'video/mp4' } } });
  const journal = memoryJournal([
    { id: `${member}:old1`, jid: member, kind: 'video', at: Date.now() - 60_000, resumes: 0, msg: video('old1') },
    { id: `${member}:old2`, jid: member, kind: 'video', at: Date.now() - 50_000, resumes: 2, msg: video('old2') },
    { id: `${member}:old3`, jid: member, kind: 'video', at: Date.now() - 40 * 60_000, resumes: 0, msg: video('old3') }
  ]);
  const downloads = [];
  const sent = [];
  const recorded = [];
  const usage = { record: async (...args) => { recorded.push(args); }, list: async () => [] };
  const handler = createMessageHandler({ tempRoot: dir, journal, usage, log: { info() {}, warn() {}, error() {} },
    downloadMediaMessage: async msg => { downloads.push(msg.key.id); return Readable.from([bytes]); } });
  t.after(() => handler.stop());
  const sock = { async sendMessage(jid, content) { sent.push({ jid, ...content }); return { key: { remoteJid: jid, fromMe: true, id: 'k' + sent.length } }; } };

  await handler.resume(sock);
  await handler.resume(sock);
  assert.deepEqual(downloads, ['old1'], 'only the fresh, not-yet-retried job is processed, once');
  assert.ok(sent.some(message => /diproses semula, tidak perlu hantar lagi/.test(message.text || '')));
  assert.equal(sent.filter(message => /tidak sempat diproses[\s\S]*hantar semula/.test(message.text || '')).length, 2);
  assert.ok(sent.some(message => message.video), 'the resumed video is delivered');
  assert.equal(journal.records.size, 0);
  assert.deepEqual(recorded, [['60123456789', 'video', bytes.length]], 'each processed video counts for its sender');

  // A new job is journaled while it runs and removed when it is done.
  await handler(sock, { type: 'notify', messages: [video('new1')] });
  assert.deepEqual(journal.saves.slice(-1), [`${member}:new1`]);
  assert.equal(journal.records.size, 0);
  // The same message delivered again after a resume is not processed twice.
  await handler(sock, { type: 'notify', messages: [video('old1')] });
  assert.deepEqual(downloads, ['old1', 'new1']);
});

test('a shutdown keeps the running job in the journal for the next process', async t => {
  const { dir, bytes } = await fixture(t);
  const journal = memoryJournal();
  let started;
  const arrived = new Promise(resolve => { started = resolve; });
  const handler = createMessageHandler({ tempRoot: dir, journal, log: { info() {}, warn() {}, error() {} },
    downloadMediaMessage: async () => {
      started();
      return new Readable({ read() {} });
    } });
  const sock = { async sendMessage(jid) { return { key: { remoteJid: jid, fromMe: true, id: 'p' } }; } };
  const job = handler(sock, { type: 'notify', messages: [{ key: { remoteJid: '60123456789@s.whatsapp.net', id: 'run1' },
    message: { videoMessage: { fileLength: bytes.length } } }] });
  await arrived;
  await handler.stop();
  await job;
  assert.deepEqual([...journal.records.keys()], ['60123456789@s.whatsapp.net:run1']);
});
