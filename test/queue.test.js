import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueue, QueueFullError } from '../src/queue.js';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('runs one job at a time and keeps order', async () => {
  const queue = createQueue({ concurrency: 1, maxPending: 5 });
  const events = [];
  const gates = [deferred(), deferred(), deferred()];

  const jobs = gates.map((gate, index) => queue.run(async () => {
    events.push(`start ${index}`);
    await gate.promise;
    events.push(`end ${index}`);
    return index;
  }));

  await new Promise(r => setImmediate(r));
  assert.deepEqual(events, ['start 0']);
  assert.equal(queue.active, 1);
  assert.equal(queue.pending, 2);

  gates.forEach(gate => gate.resolve());
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2]);
  assert.deepEqual(events, ['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2']);
  assert.equal(queue.active, 0);
});

test('rejects with QueueFullError when too many jobs are waiting', async () => {
  const queue = createQueue({ concurrency: 1, maxPending: 1 });
  const gate = deferred();
  const first = queue.run(() => gate.promise);
  const second = queue.run(() => 'second');
  await assert.rejects(queue.run(() => 'third'), QueueFullError);
  gate.resolve();
  await first;
  assert.equal(await second, 'second');
});

test('a failed job does not block the queue', async () => {
  const queue = createQueue({ concurrency: 1, maxPending: 2 });
  const failing = queue.run(async () => { throw new Error('boom'); });
  const next = queue.run(async () => 'ok');
  await assert.rejects(failing, /boom/);
  assert.equal(await next, 'ok');
});

test('aborting a waiting job removes it from the queue', async () => {
  const queue = createQueue({ concurrency: 1, maxPending: 2 });
  const gate = deferred();
  const running = queue.run(() => gate.promise);
  const controller = new AbortController();
  let ran = false;
  const waiting = queue.run(() => { ran = true; }, { signal: controller.signal });

  assert.equal(queue.pending, 1);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(queue.pending, 0);

  gate.resolve();
  await running;
  assert.equal(ran, false);
});
