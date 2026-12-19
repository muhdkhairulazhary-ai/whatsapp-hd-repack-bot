import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeEventBuffer } from '@whiskeysockets/baileys';
import pino from 'pino';
import { createMessageHandler } from '../src/baileys-media.js';
import { createConnectionManager, liveSocketOptions } from '../src/baileys-connection.js';
import { createBaileysHandler } from '../src/baileys-http.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
const phone = '12345678901';
const code = 'EXAMPLE1';
const token = 'test-only-token';
const reference = Buffer.from('test-reference');
const phoneEvent = 'CB:notification,type:link_code_companion_reg';

function phoneNotification(ref = reference) {
  return {
    tag: 'notification', attrs: { type: 'link_code_companion_reg' },
    content: [{
      tag: 'link_code_companion_reg', attrs: {},
      content: [{ tag: 'link_code_pairing_ref', attrs: {}, content: ref }]
    }]
  };
}

function setup({ creds = {}, requestCode = async () => code, save = async () => {}, eventEmitter = () => new EventEmitter(), onMessage } = {}) {
  let time = 0;
  const sockets = [];
  const timers = new Map();
  const logs = [];
  const messages = [];
  let stored = { ...creds };
  const manager = createConnectionManager({
    phone,
    reasons: { loggedOut: 401, forbidden: 403, multideviceMismatch: 411, connectionReplaced: 440, badSession: 500, restartRequired: 515 },
    log: { info: (...args) => logs.push(JSON.stringify(args)), error: (...args) => logs.push(JSON.stringify(args)), warn: (...args) => logs.push(JSON.stringify(args)) },
    now: () => time,
    schedule(fn, ms) {
      const id = Symbol();
      timers.set(id, { fn, at: time + ms });
      return id;
    },
    cancel: id => timers.delete(id),
    async loadAuth() {
      const state = { creds: { ...stored } };
      return { state, saveCreds: async () => { await save(); stored = { ...state.creds }; } };
    },
    makeSocket(state, notificationError) {
      const sock = {
        ev: eventEmitter(),
        state,
        notificationError,
        ws: Object.assign(new EventEmitter(), { isOpen: false }),
        ended: 0,
        requests: 0,
        end() { this.ended++; this.ws.isOpen = false; }
      };
      sockets.push(sock);
      return sock;
    },
    async requestPairingCode(sock, number) {
      assert.equal(number, phone);
      sock.requests++;
      sock.state.creds.me = { id: phone };
      sock.state.creds.pairingCode = code;
      return { code: await requestCode(), reference };
    },
    onMessages: onMessage ?? ((sock, event) => messages.push(event))
  });
  function http(url = '/pairing', authorization = `Bearer ${token}`, method = 'POST') {
    const headers = {};
    let status, result;
    createBaileysHandler(manager, token)({ url, method, headers: { authorization } }, {
      setHeader: (key, value) => { headers[key] = value; },
      writeHead: value => { status = value; },
      end: body => { result = JSON.parse(body); }
    });
    return { status, result, headers };
  }
  async function advance(ms) {
    time += ms;
    for (const [id, { fn, at }] of timers) {
      if (at > time) continue;
      timers.delete(id);
      fn();
    }
    await flush();
  }
  return { manager, sockets, http, advance, timers, logs, messages, stored: () => stored };
}

function disconnect(sock, statusCode, message = 'closed') {
  sock.ws.isOpen = false;
  sock.ev.emit('connection.update', {
    connection: 'close', lastDisconnect: { error: { message, output: { statusCode } } }
  });
}

test('a silently closed linked transport recovers once through the normal socket backoff', async () => {
  const { manager, sockets, advance, logs } = setup({ creds: { account: {}, me: { id: phone } } });
  await manager.start();
  const [sock] = sockets;
  sock.ws.isOpen = true;
  sock.ev.emit('connection.update', { connection: 'open' });
  await manager.recoverClosedTransport();
  assert.equal(sock.ended, 0);
  sock.ws.isOpen = false;
  sock.ws.isClosed = true;
  await manager.recoverClosedTransport();
  await advance(14_999);
  await manager.recoverClosedTransport();
  assert.equal(sock.ended, 0);
  await advance(1);
  await Promise.all([manager.recoverClosedTransport(), manager.recoverClosedTransport()]);
  assert.equal(sock.ended, 1);
  assert.equal(sockets.length, 1);
  await advance(1000);
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets[1].state.creds, sock.state.creds);
  assert.equal(logs.filter(line => line.includes('Recovering WhatsApp transport')).length, 1);
  await manager.stop();
});

test('a native terminal logout takes precedence over transport recovery', async () => {
  const { manager, sockets, advance } = setup({ creds: { account: {}, me: { id: phone } } });
  await manager.start();
  const [sock] = sockets;
  sock.ev.emit('connection.update', { connection: 'open' });
  sock.ws.isClosed = true;
  await manager.recoverClosedTransport();
  disconnect(sock, 401);
  await advance(30_000);
  await manager.recoverClosedTransport();
  assert.equal(manager.reason, 'logged_out');
  assert.equal(sockets.length, 1);
  await manager.stop();
});

test('authenticated POST starts one socket and requests one code after the challenge', async () => {
  const { manager, http, sockets, logs, stored } = setup({ creds: { me: { id: phone }, pairingCode: code } });
  await manager.start();
  assert.equal(http('/pairing', 'Bearer wrong').status, 403);
  assert.equal(http('/pairing', token).status, 403);
  assert.equal(http('/pairing', undefined, 'GET').status, 404);
  assert.equal(sockets.length, 0);
  assert.equal(http().status, 202);
  assert.equal(http().status, 202);
  await flush();
  const [sock] = sockets;
  assert.equal(sock.state.creds.me, undefined);
  sock.ws.isOpen = true;
  sock.ws.emit('open');
  assert.equal(http().result.reason, 'transport_open');
  sock.ev.emit('connection.update', { connection: 'connecting' });
  assert.equal(sock.requests, 0);
  sock.ev.emit('connection.update', { qr: 'private-challenge-one' });
  sock.ev.emit('connection.update', { qr: 'private-challenge-two' });
  assert.equal(http().result.status, 'waiting_for_whatsapp');
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(sock.requests, 1);
  assert.equal(http().result.code, code);
  assert.equal(http().headers['cache-control'], 'no-store');
  assert.equal(manager.connected, false);
  assert.equal(http('/pairing', 'Bearer wrong').result.code, undefined);
  assert.deepEqual(stored(), { me: { id: phone }, pairingCode: code });
  for (const secret of [phone, code, token, 'private-challenge']) assert.doesNotMatch(logs.join(), new RegExp(secret));
  await manager.stop();
});

test('expires a code, closes its socket, and refreshes only on an explicit authenticated POST', async () => {
  const { manager, http, sockets, advance } = setup();
  await manager.start();
  http();
  await flush();
  sockets[0].ws.isOpen = true;
  sockets[0].ev.emit('connection.update', { qr: 'ref' });
  await flush();
  await advance(60_000);
  assert.equal(sockets[0].ended, 1);
  assert.equal(http().result.status, 'pairing_code_expired');
  assert.equal(http().result.reason, 'pairing_phone_notification_missing');
  assert.equal(http().result.code, undefined);
  assert.equal(http('/pairing?refresh=1', 'Bearer wrong').status, 403);
  assert.equal(sockets.length, 1);
  assert.equal(http('/pairing?refresh=1').status, 202);
  await flush();
  assert.equal(sockets.length, 2);
  await manager.stop();
});

test('late code resolution is discarded and transient failures have a bounded retry budget', async () => {
  let resolveCode;
  const { manager, http, sockets, advance, timers } = setup({
    requestCode: () => new Promise(resolve => { resolveCode = resolve; })
  });
  await manager.start();
  http();
  await flush();
  sockets[0].ws.isOpen = true;
  sockets[0].ev.emit('connection.update', { qr: 'ref' });
  disconnect(sockets[0], 428);
  disconnect(sockets[0], 428);
  resolveCode(code);
  await flush();
  assert.equal(http().result.code, undefined);
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    assert.equal(timers.size, 1);
    await advance(delay);
    assert.equal(sockets.length, index + 2);
    disconnect(sockets.at(-1), 503);
    await flush();
  }
  assert.equal(timers.size, 0);
  assert.equal(http().result.status, 'connection_failed');
  await manager.stop();
});

test('persists signed credentials before the required restart and gates messages on open', async () => {
  let release;
  const { manager, http, sockets, advance, timers, stored, messages } = setup({
    save: () => new Promise(resolve => { release = resolve; })
  });
  await manager.start();
  http();
  await flush();
  const [sock] = sockets;
  sock.ws.isOpen = true;
  sock.ev.emit('connection.update', { qr: 'ref' });
  await flush();
  sock.ws.emit(phoneEvent, phoneNotification());
  sock.state.creds.registered = true;
  sock.ev.emit('creds.update');
  sock.ws.emit('CB:iq,,pair-success');
  sock.state.creds.account = { signed: true };
  sock.state.creds.me = { id: 'linked-device' };
  sock.ev.emit('creds.update');
  sock.ev.emit('connection.update', { isNewLogin: true });
  assert.equal(http().result.code, undefined);
  disconnect(sock, 515);
  await flush();
  assert.equal(timers.size, 0);
  release();
  await flush();
  await advance(0);
  assert.equal(sockets.length, 2);
  assert.equal(stored().me.id, 'linked-device');
  assert.equal(stored().pairingCode, undefined);
  sockets[1].ev.emit('messages.upsert', { messages: [] });
  assert.equal(messages.length, 0);
  sockets[1].ev.emit('connection.update', { connection: 'open' });
  assert.equal(http().result.status, 'already_linked');
  assert.equal(manager.connected, true);
  sockets[1].ev.emit('messages.upsert', { messages: [] });
  assert.equal(messages.length, 1);
  disconnect(sockets[1], 440);
  await flush();
  assert.equal(http().result.status, 'connection_failed');
  assert.equal(timers.size, 0);
  await manager.stop();
});

test('QR challenge exhaustion, handshake deadline and pairing send failure are diagnosed separately', async () => {
  const { manager, http, sockets, advance } = setup({
    requestCode: async () => { throw Object.assign(new Error('private failure'), { output: { statusCode: 428 } }); }
  });
  await manager.start();
  http();
  await flush();
  await advance(60_000);
  assert.equal(http().result.reason, 'handshake_deadline');
  await advance(1000);
  sockets[1].ws.isOpen = true;
  sockets[1].ev.emit('connection.update', { qr: 'ref' });
  await flush();
  assert.equal(http().result.reason, 'pairing_request_failed');
  assert.equal(sockets[1].ended, 1);
  await advance(2000);
  disconnect(sockets[2], 408, 'QR refs attempts ended');
  await flush();
  assert.equal(http().result.status, 'connecting');
  assert.equal(http().result.reason, 'qr_refs_exhausted');
  await manager.stop();
});

test('credential storage failure stops the connection without reconnecting', async () => {
  const { manager, http, sockets, timers } = setup({
    creds: { me: { id: 'linked-device' }, account: {} },
    save: async () => { throw new Error('private storage path'); }
  });
  await manager.start();
  sockets[0].ev.emit('creds.update');
  await flush();
  assert.equal(sockets[0].ended, 1);
  assert.equal(http().result.reason, 'credential_storage_failed');
  assert.equal(timers.size, 0);
  await manager.stop();
});

test('registration rejection exposes only its numeric code and waits for manual retry', async () => {
  const { manager, http, sockets, timers, logs } = setup({
    requestCode: async () => {
      throw Object.assign(new Error('private server text'), { reason: 'pairing_hello_rejected', statusCode: 429 });
    }
  });
  await manager.start();
  http();
  await flush();
  sockets[0].ws.isOpen = true;
  sockets[0].ev.emit('connection.update', { qr: 'ref' });
  await flush();
  assert.deepEqual(http().result, { status: 'connection_failed', reason: 'pairing_hello_rejected', statusCode: 429 });
  assert.equal(timers.size, 0);
  assert.doesNotMatch(logs.join(), /private server text/);
  await manager.stop();
});

test('distinguishes a phone notification, finish acknowledgement and missing signed response', async () => {
  const { manager, http, sockets, logs, stored, timers, advance } = setup();
  await manager.start();
  http();
  await flush();
  const [sock] = sockets;
  sock.ws.isOpen = true;
  sock.ev.emit('connection.update', { qr: 'ref' });
  await flush();
  assert.equal(http().result.code, code);

  sock.ws.emit(phoneEvent, phoneNotification());
  assert.equal(http().result.reason, 'pairing_phone_notification_received');
  assert.equal(http().result.code, undefined);
  assert.equal(sock.state.creds.pairingCode, code);
  sock.notificationError(406);
  assert.match(logs.join(), /notification_processing_error_during_pairing/);
  assert.doesNotMatch(logs.join(), /test-reference/);

  sock.state.creds.registered = true;
  sock.ev.emit('creds.update');
  assert.equal(http().result.reason, 'pairing_finish_acknowledged');
  assert.deepEqual(stored(), {});
  await advance(60_000);
  assert.equal(http().result.reason, 'pairing_signed_response_missing');
  assert.equal(timers.size, 0);
  await manager.stop();
});

test('an invalid signed pair response receives a distinct safe status', async () => {
  const { manager, http, sockets, logs, stored } = setup();
  await manager.start();
  http();
  await flush();
  const [sock] = sockets;
  sock.ws.isOpen = true;
  sock.ev.emit('connection.update', { qr: 'ref' });
  await flush();
  sock.ws.emit(phoneEvent, phoneNotification());
  sock.ws.emit('CB:iq,,pair-success', { private: 'signed response bytes' });
  disconnect(sock, 400, 'private verification detail');
  await flush();
  assert.equal(http().result.reason, 'pairing_signed_response_failed');
  assert.deepEqual(stored(), {});
  assert.doesNotMatch(logs.join(), /signed response bytes|private verification detail/);
  await manager.stop();
});

test('an unrelated phone notification cannot advance a confirmed pairing', async () => {
  const { manager, http, sockets, logs, timers, stored } = setup();
  await manager.start();
  http();
  await flush();
  const [sock] = sockets;
  sock.ws.isOpen = true;
  sock.ev.emit('connection.update', { qr: 'ref' });
  await flush();
  assert.equal(http().result.code, code);
  sock.ws.emit(phoneEvent, phoneNotification(Buffer.from('unrelated-private-reference')));
  await flush();
  assert.deepEqual(http().result, { status: 'connection_failed', reason: 'pairing_phone_reference_mismatch' });
  assert.equal(sock.ended, 1);
  assert.equal(timers.size, 0);
  assert.deepEqual(stored(), {});
  assert.doesNotMatch(logs.join(), /unrelated-private-reference/);
  await manager.stop();
});

test('live socket policy enables server props, skips history import and delivers buffered commands after authenticated open', async () => {
  assert.equal(liveSocketOptions.fireInitQueries, true);
  assert.equal(liveSocketOptions.shouldSyncHistoryMessage({ syncType: 3 }), false);
  const output = [];
  const handler = createMessageHandler({ log: { error() {} } });
  const { manager, sockets, http, advance } = setup({
    eventEmitter: () => makeEventBuffer(pino({ level: 'silent' })),
    onMessage: handler
  });
  await manager.start();
  http();
  await flush();
  const sock = sockets[0];
  sock.sendMessage = async (jid, message) => output.push(message.text);
  sock.ws.isOpen = true;
  sock.ws.emit('open');
  sock.state.creds.account = {};
  const send = id => sock.ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { remoteJid: 'fixture@s.whatsapp.net', id }, message: { conversation: '.ping' } }
  ] });
  send('before-open');
  await flush();
  assert.deepEqual(output, []);
  sock.ev.buffer();
  send('buffered');
  sock.ev.emit('connection.update', { connection: 'open' });
  await flush();
  assert.deepEqual(output, ['🏓 Pong!']);
  await advance(30_000);
  assert.deepEqual(output, ['🏓 Pong!', '🏓 Pong!']);
  await manager.stop();
  await handler.stop();
});

test('a WhatsApp event buffer that stays on after startup is flushed so commands are not lost', async () => {
  const output = [];
  const handler = createMessageHandler({ log: { error() {} } });
  const { manager, sockets, http, advance, logs } = setup({
    eventEmitter: () => makeEventBuffer(pino({ level: 'silent' })),
    onMessage: handler
  });
  await manager.start();
  http();
  await flush();
  const sock = sockets[0];
  sock.sendMessage = async (jid, message) => output.push(message.text);
  sock.ws.isOpen = true;
  sock.ws.emit('open');
  sock.state.creds.account = {};
  sock.ev.emit('connection.update', { connection: 'open' });
  await advance(30_000);
  assert.equal(sock.ev.isBuffering(), false);
  // Much later Baileys enters buffering again and never flushes.
  sock.ev.buffer();
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [
    { key: { remoteJid: 'fixture@s.whatsapp.net', id: 'stuck' }, message: { conversation: '.ping' } }
  ] });
  await flush();
  assert.deepEqual(output, []);
  await advance(15_000);
  assert.deepEqual(output, [], 'a short buffer is left alone on the first check');
  await advance(15_000);
  assert.deepEqual(output, ['🏓 Pong!']);
  assert.ok(logs.some(line => line.includes('event_buffer_stuck_flushed')));
  await manager.stop();
  await handler.stop();
});

test('a linked bot that gave up reconnecting starts again after two idle minutes, but never after logout', async () => {
  const { manager, sockets, advance, timers, logs } = setup({ creds: { account: {} } });
  await manager.start();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000]) {
    disconnect(sockets.at(-1), 428);
    await flush();
    await advance(delay);
  }
  disconnect(sockets.at(-1), 428);
  await flush();
  assert.equal(timers.size, 0, 'retry budget exhausted');
  const before = sockets.length;
  assert.equal(manager.revive(), false);
  await advance(60_000);
  assert.equal(manager.revive(), false, 'not idle long enough yet');
  await advance(60_000);
  assert.equal(manager.revive(), true);
  await flush();
  assert.equal(sockets.length, before + 1);
  assert.ok(logs.some(line => line.includes('idle_reconnect')));
  disconnect(sockets.at(-1), 401);
  await flush();
  manager.revive();
  await advance(300_000);
  assert.equal(manager.revive(), false, 'a logout waits for pairing');
  assert.equal(sockets.length, before + 1);
  await manager.stop();
});

test('linked network failures have one bounded retry at a time and a terminal logout stays terminal', async () => {
  const { manager, http, sockets, advance, timers } = setup({ creds: { account: {} } });
  await manager.start();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000]) {
    const socket = sockets.at(-1);
    disconnect(socket, 428);
    disconnect(socket, 428);
    await flush();
    assert.equal(timers.size, 1);
    await advance(delay);
  }
  assert.equal(sockets.length, 7);
  disconnect(sockets.at(-1), 401);
  await flush();
  assert.equal(http('/pairing?refresh=1').result.reason, 'logged_out');
  await advance(64000);
  assert.equal(sockets.length, 7);
  assert.equal(timers.size, 0);
  await manager.stop();
});

test('a 500 stream error on a linked bot is retried, and only repeated 500s without reconnecting stop it', async () => {
  const { manager, sockets, advance, timers, logs } = setup({ creds: { account: {} } });
  await manager.start();
  disconnect(sockets.at(-1), 500);
  await flush();
  assert.equal(timers.size, 1, 'a single 500 schedules a retry');
  await advance(64_000);
  assert.equal(sockets.length, 2);
  sockets.at(-1).ev.emit('connection.update', { connection: 'open' });
  await flush();
  assert.equal(manager.connected, true);
  for (let i = 0; i < 2; i++) {
    disconnect(sockets.at(-1), 500);
    await flush();
    assert.equal(timers.size, 1, 'still retrying');
    await advance(64_000);
  }
  const before = sockets.length;
  disconnect(sockets.at(-1), 500);
  await flush();
  assert.equal(timers.size, 0, 'three 500s in a row without opening stop retrying');
  assert.ok(logs.some(line => line.includes('bad_session_repeated')));
  await advance(300_000);
  assert.equal(manager.revive(), false);
  assert.equal(sockets.length, before);
  await manager.stop();
});
