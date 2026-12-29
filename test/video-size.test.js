import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { repackVideo } from '../src/ffmpeg.js';
import { planHevcSize } from '../src/video-size.js';

const run = promisify(execFile);

test('HEVC bitrate budget includes frame rate, audio, container and VBV headroom', () => {
  const video = { width: 1080, height: 1920, avg_frame_rate: '60/1', bit_rate: '8000000' };
  const budget = { duration: 60, maxBytes: 108_000_000, video, audio: { bit_rate: '256000' } };
  const high = planHevcSize(budget);
  const low = planHevcSize({ ...budget, video: { ...video, avg_frame_rate: '30/1' } });
  assert.ok(high.estimatedBytes <= budget.maxBytes * 0.95);
  assert.ok(high.minimumKbps > low.minimumKbps);
  assert.ok(planHevcSize({ ...budget, maxBytes: 1_000_000 }).videoKbps < high.minimumKbps);
  assert.equal(planHevcSize(budget, 7000).videoKbps, 7000);
  assert.ok(planHevcSize({ ...budget, audio: { bit_rate: '1000000' } }).videoKbps < high.videoKbps);
});

test('HEVC budgeting limits source bitrate growth and retains the high-frame-rate quality floor', () => {
  const video = { width: 1080, height: 1920, avg_frame_rate: '30/1', bit_rate: '4000000' };
  const budget = { duration: 30, maxBytes: 150_000_000, video };
  assert.equal(planHevcSize(budget).videoKbps, 6600);
  const high = planHevcSize({ ...budget, video: { ...video, bit_rate: '1000000', avg_frame_rate: '60/1' } });
  assert.equal(high.minimumKbps, 5599);
  assert.ok(high.videoKbps >= high.minimumKbps);
});

test('Smart Copy checks the output limit without falling back to encoding', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wa-copy-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.mp4');
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=400', '-t', '0.5', '-c:v', 'libx264', '-c:a', 'aac', input]);
  const attempts = [];
  await assert.rejects(repackVideo(input, path.join(dir, 'output.mp4'), {
    statusVideo: true, maxOutputBytes: 1000, onVideoStage: sample => {
      if (sample.stage === 'attempt') attempts.push(sample.videoMode);
    }
  }), { reason: 'output_limit', stage: 'verification' });
  assert.deepEqual(attempts, ['copy']);
});

async function fixture(t, { portrait = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wa-size-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.mov');
  const output = path.join(dir, 'output.mp4');
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    portrait ? 'testsrc2=size=1080x1920:rate=60' : 'testsrc2=size=160x96:rate=30',
    '-t', portrait ? '1' : '0.5', '-c:v', 'libx265', '-preset', 'ultrafast', '-threads:v', '1',
    '-x265-params', portrait ? 'pools=none:frame-threads=1:log-level=error' : 'pools=none:frame-threads=1:log-level=error:lossless=1', input]);
  return { dir, input, output };
}

test('real 1080p60 HEVC is capped and retains resolution and frame rate', async t => {
  const { input, output } = await fixture(t, { portrait: true });
  const baseline = await repackVideo(input, output, { statusVideo: true });
  const plans = [];
  const maxOutputBytes = 1_800_000;
  const result = await repackVideo(input, output, { statusVideo: true, maxOutputBytes, onSizePlan: plan => plans.push(plan) });
  assert.ok(baseline.output.bytes > maxOutputBytes);
  assert.ok(result.output.bytes <= maxOutputBytes);
  assert.equal(plans.length, 1);
  assert.equal(result.output.width, 1080);
  assert.equal(result.output.height, 1920);
  assert.equal(result.output.fps, '60/1');
});

test('an oversized HEVC encode retries once at a lower bitrate and never retries a cancelled job', async t => {
  const { dir, input, output } = await fixture(t);
  const previousPath = process.env.PATH;
  t.after(() => { process.env.PATH = previousPath; });
  const count = path.join(dir, 'attempts');
  await writeFile(path.join(dir, 'ffmpeg'), `#!/bin/sh
for arg do output="$arg"; done
echo attempt >> "${count}"
truncate -s 350000 "$output"
`, { mode: 0o700 });
  process.env.PATH = `${dir}:${previousPath}`;
  const plans = [];
  const stages = [];
  await assert.rejects(repackVideo(input, output, {
    statusVideo: true, maxOutputBytes: 300_000, onSizePlan: plan => plans.push(plan),
    onVideoStage: stage => stages.push(stage)
  }), { reason: 'output_limit' });
  assert.equal(plans.length, 2);
  assert.ok(plans[1].videoKbps < plans[0].videoKbps);
  assert.deepEqual(stages.map(fields => fields.stage === 'attempt' ? fields.attempt : fields.stage),
    [1, 'validating', 2, 'validating']);
  assert.equal((await readFile(count, 'utf8')).trim().split('\n').length, 2);

  const cancelled = new AbortController();
  await assert.rejects(repackVideo(input, output, {
    statusVideo: true, maxOutputBytes: 300_000, signal: cancelled.signal,
    onStage: stage => { if (stage.stage === 'verification') cancelled.abort(); }
  }), { reason: 'cancelled' });
  assert.equal((await readFile(count, 'utf8')).trim().split('\n').length, 3);
});

test('downscaleTarget fits UHD inside 1080p in the coded orientation and leaves smaller video alone', async () => {
  const { downscaleTarget } = await import('../src/ffmpeg.js');
  assert.deepEqual(downscaleTarget({ width: 3840, height: 2160 }), { width: 1920, height: 1080 });
  assert.deepEqual(downscaleTarget({ width: 2160, height: 3840, sample_aspect_ratio: '1:1' }), { width: 1080, height: 1920 });
  assert.deepEqual(downscaleTarget({ width: 2560, height: 1440, sample_aspect_ratio: 'N/A' }), { width: 1920, height: 1080 });
  assert.deepEqual(downscaleTarget({ width: 4096, height: 2160 }), { width: 1920, height: 1012 });
  assert.equal(downscaleTarget({ width: 1920, height: 1080 }), null);
  assert.equal(downscaleTarget({ width: 3840, height: 2160, sample_aspect_ratio: '4:3' }), null);
});

test('standardRotation accepts the translation iPhone stores with a portrait rotation', async () => {
  const { standardRotation } = await import('../src/ffmpeg.js');
  const matrix = rows => ({ side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90,
    displaymatrix: '\n' + rows.map((row, i) => `0000000${i}: ${row.join(' ')}`).join('\n') + '\n' }] });
  assert.equal(standardRotation(matrix([[0, 65536, 0], [-65536, 0, 0], [141557760, 0, 1073741824]])), true);
  assert.equal(standardRotation(matrix([[0, 65536, 0], [-65536, 0, 0], [0, 0, 1073741824]])), true);
  assert.equal(standardRotation(matrix([[0, 65536, 5], [-65536, 0, 0], [0, 0, 1073741824]])), false);
  assert.equal(standardRotation(matrix([[32768, 0, 0], [0, 65536, 0], [0, 0, 1073741824]])), false);
});

test('re-encoded HE-AAC audio that starts late but ends in place passes; a real shift does not', async () => {
  const { verifyStatusVideo } = await import('../src/ffmpeg.js');
  const video = { codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p', width: 576, height: 576, avg_frame_rate: '30/1',
    r_frame_rate: '30/1', start_time: '0', duration: '45.8', sample_aspect_ratio: '1:1', codec_tag_string: 'avc1' };
  const audio = (start, duration, profile = 'LC') => ({ codec_name: 'aac', profile, channels: 2, sample_rate: '44100', start_time: String(start), duration: String(duration) });
  const media = a => ({ brand: 'isom', duration: 45.8, video: { ...video }, audio: a });
  const input = media(audio(0, 45.766, 'HE-AACv2'));
  // Render's ffmpeg 5.1: audio starts 0.137 s later, ends at the same time.
  assert.doesNotThrow(() => verifyStatusVideo(input, media(audio(0.137, 45.629)), false, true));
  // Same gap with audio copied, or with the end moved as well, is still rejected.
  assert.throws(() => verifyStatusVideo(input, media(audio(0.137, 45.629)), false, false), /compatibility/);
  assert.throws(() => verifyStatusVideo(input, media(audio(0.137, 45.766)), false, true), /compatibility/);
});
