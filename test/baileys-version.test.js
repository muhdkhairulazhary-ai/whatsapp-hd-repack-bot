import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWaVersion, resolveWaVersion } from '../src/baileys-version.js';

function fakeLog() {
  const entries = [];
  return {
    entries,
    info: (data, msg) => entries.push(['info', data, msg]),
    warn: (data, msg) => entries.push(['warn', data, msg])
  };
}

test('parses comma and dot separated versions', () => {
  assert.deepEqual(parseWaVersion('2,3000,1027934701'), [2, 3000, 1027934701]);
  assert.deepEqual(parseWaVersion(' 2.3000.1027934701 '), [2, 3000, 1027934701]);
  for (const bad of ['', undefined, 'latest', '2,3000', '2,3000,x', '2,3000,1,4', '-2,3000,1']) {
    assert.equal(parseWaVersion(bad), undefined, String(bad));
  }
});

test('does nothing by default and never calls the lookup', async () => {
  let called = false;
  const version = await resolveWaVersion({ env: {}, fetchLatest: () => { called = true; }, log: fakeLog() });
  assert.equal(version, undefined);
  assert.equal(called, false);
});

test('a fixed version wins over the lookup', async () => {
  let called = false;
  const log = fakeLog();
  const version = await resolveWaVersion({
    env: { BAILEYS_WA_VERSION: '2,3000,1027934701', BAILEYS_FETCH_LATEST_VERSION: '1' },
    fetchLatest: () => { called = true; },
    log
  });
  assert.deepEqual(version, [2, 3000, 1027934701]);
  assert.equal(called, false);
  assert.equal(log.entries[0][1].source, 'env');
});

test('an invalid fixed version is ignored with a warning', async () => {
  const log = fakeLog();
  const version = await resolveWaVersion({ env: { BAILEYS_WA_VERSION: 'newest' }, log });
  assert.equal(version, undefined);
  assert.equal(log.entries[0][0], 'warn');
  assert.equal(log.entries[0][1].reason, 'invalid_wa_version');
});

test('the lookup is used only when enabled and returns a valid latest version', async () => {
  const log = fakeLog();
  const version = await resolveWaVersion({
    env: { BAILEYS_FETCH_LATEST_VERSION: '1' },
    fetchLatest: async () => ({ version: [2, 3000, 1099999999], isLatest: true }),
    log
  });
  assert.deepEqual(version, [2, 3000, 1099999999]);
  assert.equal(log.entries[0][1].source, 'latest');
});

test('falls back to the bundled version when the lookup fails', async () => {
  const env = { BAILEYS_FETCH_LATEST_VERSION: '1' };
  const cases = {
    notLatest: async () => ({ version: [2, 3000, 1], isLatest: false }),
    malformed: async () => ({ version: ['a', 'b', 'c'] }),
    empty: async () => undefined,
    throws: async () => { throw new Error('network'); }
  };
  for (const [name, fetchLatest] of Object.entries(cases)) {
    const log = fakeLog();
    assert.equal(await resolveWaVersion({ env, fetchLatest, log }), undefined, name);
    assert.equal(log.entries.at(-1)[0], 'warn', name);
  }
  assert.equal(await resolveWaVersion({ env, log: fakeLog() }), undefined, 'missing function');
});

test('a hanging lookup times out instead of blocking startup', async () => {
  const log = fakeLog();
  const started = Date.now();
  const version = await resolveWaVersion({
    env: { BAILEYS_FETCH_LATEST_VERSION: '1' },
    fetchLatest: () => new Promise(() => {}),
    log,
    timeoutMs: 30
  });
  assert.equal(version, undefined);
  assert.ok(Date.now() - started < 1000);
  assert.equal(log.entries.at(-1)[1].reason, 'latest_version_timeout');
});
