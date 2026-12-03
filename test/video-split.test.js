import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSplitSeconds, planParts } from '../src/video-split.js';

test('split is off unless configured', () => {
  for (const value of [undefined, '', '0', 0]) assert.equal(parseSplitSeconds(value), 0, String(value));
  assert.equal(parseSplitSeconds('30'), 30);
  for (const bad of ['4', '61', '-1', 'abc', '1.5']) assert.throws(() => parseSplitSeconds(bad), /BOT_SPLIT_SECONDS/, bad);
});

test('short videos and disabled splitting stay as one part', () => {
  assert.equal(planParts(25, 30), 1);
  assert.equal(planParts(30, 30), 1);
  assert.equal(planParts(500, 0), 1);
  assert.equal(planParts(NaN, 30), 1);
});

test('long videos are divided and capped', () => {
  assert.equal(planParts(31, 30), 2);
  assert.equal(planParts(95, 30), 4);
  assert.throws(() => planParts(400, 30, 10), error => error.reason === 'duration_limit' && error.details.limitSeconds === 300);
});
