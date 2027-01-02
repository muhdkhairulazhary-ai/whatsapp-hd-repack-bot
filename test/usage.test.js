import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openUsage } from '../src/usage.js';
import { parseCommand, usageReport } from '../src/commands.js';

test('USERS and STATS map to the users command', () => {
  assert.equal(parseCommand('USERS'), 'users');
  assert.equal(parseCommand('/stats'), 'users');
  assert.equal(parseCommand(' stats '), 'users');
  assert.equal(parseCommand('status'), 'status');
});

test('records per-number usage and lists newest first', async () => {
  const usage = openUsage('');
  await usage.record('60111111111', { bytes: 2 * 1024 * 1024, now: 1000 });
  await usage.record('60111111111', { bytes: 1 * 1024 * 1024, now: 2000 });
  await usage.record('+60 12-345 6789', { bytes: 500 * 1024, now: 3000 });

  const list = usage.summary();
  assert.equal(usage.size, 2);
  assert.equal(list[0].number, '60123456789');
  assert.equal(list[1].number, '60111111111');
  assert.equal(list[1].count, 2);
  assert.equal(list[1].bytes, 3 * 1024 * 1024);
  assert.equal(list[1].first, 1000);
  assert.equal(list[1].last, 2000);
});

test('persists to disk and reloads', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'usage-test-'));
  const file = path.join(dir, 'nested', 'usage.json');
  try {
    const first = openUsage(file);
    await first.record('60123456789', { bytes: 1024, now: 5000 });

    const second = openUsage(file);
    await second.ready;
    const list = second.summary();
    assert.equal(list.length, 1);
    assert.equal(list[0].number, '60123456789');
    assert.equal(list[0].count, 1);
    assert.equal(list[0].last, 5000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('usage report is readable and handles the empty case', () => {
  assert.match(usageReport([]), /Belum ada pengguna/);
  const report = usageReport([{ number: '60123456789', count: 3, bytes: 5 * 1024 * 1024, first: 1, last: 2 }]);
  assert.match(report, /\+60123456789/);
  assert.match(report, /3 video/);
  assert.match(report, /Jumlah: 1 nombor/);
});
