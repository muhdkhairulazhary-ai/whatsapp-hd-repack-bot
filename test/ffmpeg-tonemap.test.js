import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStatusArgs, TONEMAP_FILTERS, tonemapMode } from '../src/ffmpeg.js';

const audio = { index: 1, codec_name: 'aac', profile: 'LC', channels: 2 };
const hlg = { index: 0, codec_name: 'hevc', color_transfer: 'arib-std-b67', width: 1920, height: 1080 };
const run = (video, env) => {
  const before = process.env.BOT_TONEMAP_SDR;
  if (env === undefined) delete process.env.BOT_TONEMAP_SDR; else process.env.BOT_TONEMAP_SDR = env;
  try { return buildStatusArgs('in.mov', 'out.mp4', { duration: 5, video, audio }); }
  finally { if (before === undefined) delete process.env.BOT_TONEMAP_SDR; else process.env.BOT_TONEMAP_SDR = before; }
};

test('tone mapping is off by default', () => {
  const plan = run(hlg, undefined);
  assert.equal(plan.tonemap, false);
  assert.ok(!plan.args.includes('-vf'));
  assert.ok(!plan.args.includes('-color_trc'));
});

test('enabled: HLG and PQ sources get the filter and BT.709 tags', () => {
  for (const transfer of ['arib-std-b67', 'smpte2084']) {
    const plan = run({ ...hlg, color_transfer: transfer }, '1');
    assert.equal(plan.tonemap, true);
    assert.equal(plan.args[plan.args.indexOf('-vf') + 1], TONEMAP_FILTERS.simple);
    assert.equal(plan.args[plan.args.indexOf('-color_trc') + 1], 'bt709');
  }
});

test('enabled: SDR sources are untouched and odd sizes still get padded after tone mapping', () => {
  assert.equal(run({ ...hlg, color_transfer: 'bt709' }, '1').tonemap, false);
  const plan = run({ ...hlg, width: 1919 }, '1');
  assert.equal(plan.args[plan.args.indexOf('-vf') + 1], `${TONEMAP_FILTERS.simple},pad=ceil(iw/2)*2:ceil(ih/2)*2`);
});

test('modes: 1 and simple are the direct conversion, mobius and hable are selectable, junk is off', () => {
  assert.equal(tonemapMode('1'), 'simple');
  assert.equal(tonemapMode('SIMPLE'), 'simple');
  assert.equal(tonemapMode('mobius'), 'mobius');
  assert.equal(tonemapMode('hable'), 'hable');
  for (const bad of [undefined, '', '0', 'yes', 'constructor']) assert.equal(tonemapMode(bad), undefined, String(bad));
  assert.equal(run(hlg, 'hable').args[run(hlg, 'hable').args.indexOf('-vf') + 1], TONEMAP_FILTERS.hable);
});
