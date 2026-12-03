import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createBaileysHandler } from '../src/baileys-http.js';

test('public GET /health returns only HTTP liveness without accessing WhatsApp state', async t => {
  const connection = new Proxy({}, {
    get() { assert.fail('HTTP liveness must not access the connection'); }
  });
  const server = http.createServer(createBaileysHandler(connection, 'private-test-token'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base + '/health');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(await response.text(), '{"status":"ok"}');

  const pairing = await fetch(base + '/pairing', { method: 'POST' });
  assert.equal(pairing.status, 403);
  await pairing.text();
});

test('HEAD /health returns 200 for uptime monitors and does not touch WhatsApp state', async t => {
  const connection = new Proxy({}, {
    get() { assert.fail('HTTP liveness must not access the connection'); }
  });
  const server = http.createServer(createBaileysHandler(connection, 'private-test-token'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const head = await fetch(base + '/health', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await fetch(base + '/other', { method: 'HEAD' })).status, 404);
});

test('/ready reflects the WhatsApp connection for GET and HEAD without exposing details', async t => {
  const state = { connected: true };
  const server = http.createServer(createBaileysHandler(state, 'private-test-token'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  let response = await fetch(base + '/ready');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"status":"ok"}');
  assert.equal((await fetch(base + '/ready', { method: 'HEAD' })).status, 200);

  state.connected = false;
  response = await fetch(base + '/ready');
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"status":"disconnected"}');
  assert.equal((await fetch(base + '/ready', { method: 'HEAD' })).status, 503);
  assert.equal((await fetch(base + '/health')).status, 200);
});
