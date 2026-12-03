import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, utimes, readdir, rm, mkdir } from 'node:fs/promises';
import { purgeStaleTemp } from '../src/tempfiles.js';

test('removes only old entries that match the prefix', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'purge-test-'));
  try {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await writeFile(path.join(dir, 'wa-repack-old'), 'x');
    await utimes(path.join(dir, 'wa-repack-old'), old, old);
    await mkdir(path.join(dir, 'wa-repack-olddir'));
    await utimes(path.join(dir, 'wa-repack-olddir'), old, old);
    await writeFile(path.join(dir, 'wa-repack-fresh'), 'x');
    await writeFile(path.join(dir, 'other-old'), 'x');
    await utimes(path.join(dir, 'other-old'), old, old);

    const removed = await purgeStaleTemp(dir, { prefix: 'wa-repack-', maxAgeMs: 60 * 60 * 1000 });
    assert.equal(removed, 2);
    assert.deepEqual((await readdir(dir)).sort(), ['other-old', 'wa-repack-fresh']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('maxAgeMs 0 clears everything and a missing directory is fine', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'purge-test-'));
  try {
    await writeFile(path.join(dir, 'a'), 'x');
    assert.equal(await purgeStaleTemp(dir, { maxAgeMs: 0 }), 1);
    assert.equal(await purgeStaleTemp(path.join(dir, 'missing')), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
