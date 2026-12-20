import test from 'node:test';
import assert from 'node:assert/strict';
import { unreclaimableMemory, mediaMemoryPressure } from '../src/runtime-diagnostics.js';

const mib = 1024 ** 2;

test('a freshly downloaded video in the page cache does not count as used memory', () => {
  const memory = { cgroupLimitBytes: 512 * mib, cgroupBytes: 430 * mib, rssBytes: 170 * mib,
    fileCacheBytes: 260 * mib, shmemBytes: 0, inactiveFileBytes: 60 * mib };
  assert.equal(unreclaimableMemory(memory), 170 * mib);
  assert.equal(mediaMemoryPressure(memory), false);
});

test('tmpfs pages stay counted, and older readings fall back to inactive_file', () => {
  assert.equal(unreclaimableMemory({ cgroupBytes: 430 * mib, rssBytes: 100 * mib,
    fileCacheBytes: 260 * mib, shmemBytes: 140 * mib }), 310 * mib);
  assert.equal(unreclaimableMemory({ cgroupBytes: 430 * mib, rssBytes: 100 * mib, inactiveFileBytes: 30 * mib }), 400 * mib);
  assert.equal(unreclaimableMemory({ rssBytes: 90 * mib }), 90 * mib);
});
