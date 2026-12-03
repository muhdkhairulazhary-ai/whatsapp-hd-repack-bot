import test from 'node:test';
import assert from 'node:assert/strict';
import { hevcPreset } from '../src/ffmpeg.js';

test('HEVC preset defaults to ultrafast and only accepts the listed presets', () => {
  assert.equal(hevcPreset(undefined), 'ultrafast');
  assert.equal(hevcPreset(''), 'ultrafast');
  assert.equal(hevcPreset('SuperFast'), 'superfast');
  assert.equal(hevcPreset('veryfast'), 'veryfast');
  for (const bad of ['slow', 'placebo', 'x', '--help']) assert.equal(hevcPreset(bad), 'ultrafast', bad);
});
