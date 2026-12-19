import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { compatibleFullRangeH264, compatibleHevcSdr, flagEnabled, repackVideo } from '../src/ffmpeg.js';

const exec = promisify(execFile);

async function clip(t, { hdr = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'shelby-hevc-sdr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mov');
  const params = hdr ? 'pools=none:frame-threads=1:log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc'
    : 'pools=none:frame-threads=1:log-level=error';
  await exec('ffmpeg', ['-v', 'error', '-filter_threads', '1', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '0.7', '-c:v', 'libx265', '-threads:v', '1',
    '-pix_fmt', hdr ? 'yuv420p10le' : 'yuv420p', '-x265-params', params,
    ...(hdr ? ['-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc'] : []),
    '-tag:v', 'hvc1', '-c:a', 'aac', '-ac', '2', input]);
  return { input, output: join(dir, 'output.mp4') };
}

function withEnv(t, value) {
  const before = process.env.BOT_COPY_HEVC_SDR;
  if (value === undefined) delete process.env.BOT_COPY_HEVC_SDR; else process.env.BOT_COPY_HEVC_SDR = value;
  t.after(() => { if (before === undefined) delete process.env.BOT_COPY_HEVC_SDR; else process.env.BOT_COPY_HEVC_SDR = before; });
}

test('SDR HEVC is still re-encoded by default', async t => {
  withEnv(t, undefined);
  const { input, output } = await clip(t);
  const result = await repackVideo(input, output, { statusVideo: true });
  assert.equal(result.videoMode, 'encode');
});

test('with BOT_COPY_HEVC_SDR=1 an SDR HEVC source is copied with the hvc1 tag', async t => {
  withEnv(t, '1');
  const { input, output } = await clip(t);
  const result = await repackVideo(input, output, { statusVideo: true });
  assert.equal(result.videoMode, 'copy');
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries',
    'stream=codec_name,codec_tag_string', '-of', 'csv=p=0', output]);
  assert.equal(stdout.trim(), 'hevc,hvc1');
});

test('HDR and 10-bit sources are never treated as SDR HEVC', async t => {
  withEnv(t, '1');
  const base = { codec_name: 'hevc', profile: 'Main', pix_fmt: 'yuv420p', codec_tag_string: 'hvc1', width: 1080, height: 1920 };
  assert.equal(compatibleHevcSdr(base), true);
  assert.equal(compatibleHevcSdr({ ...base, color_transfer: 'arib-std-b67' }), false);
  assert.equal(compatibleHevcSdr({ ...base, profile: 'Main 10', pix_fmt: 'yuv420p10le' }), false);
  assert.equal(compatibleHevcSdr({ ...base, side_data_list: [{ side_data_type: 'DOVI configuration record' }] }), false);
  assert.equal(compatibleHevcSdr({ ...base, width: 1081 }), false);
  const { input, output } = await clip(t, { hdr: true });
  const result = await repackVideo(input, output, { statusVideo: true });
  assert.equal(result.videoMode, 'encode');
});

test('with BOT_COPY_HEVC_SDR=1 full-range H.264 (yuvj420p) is copied instead of re-encoded', async t => {
  withEnv(t, '1');
  const base = { codec_name: 'h264', profile: 'High', pix_fmt: 'yuvj420p', width: 1080, height: 1920, field_order: 'progressive' };
  assert.equal(compatibleFullRangeH264(base), true);
  assert.equal(compatibleFullRangeH264({ ...base, pix_fmt: 'yuv420p' }), false, 'limited range is already copied by default');
  assert.equal(compatibleFullRangeH264({ ...base, profile: 'High 10' }), false);
  const dir = await mkdtemp(join(tmpdir(), 'shelby-fullrange-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mov');
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=500',
    '-t', '0.7', '-c:v', 'libx264', '-threads:v', '1', '-pix_fmt', 'yuvj420p', '-c:a', 'aac', '-ac', '2', input]);
  const result = await repackVideo(input, join(dir, 'output.mp4'), { statusVideo: true });
  assert.equal(result.videoMode, 'copy');
});

test('full-range H.264 is still re-encoded by default', async t => {
  withEnv(t, undefined);
  const dir = await mkdtemp(join(tmpdir(), 'shelby-fullrange-off-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mov');
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=500',
    '-t', '0.7', '-c:v', 'libx264', '-threads:v', '1', '-pix_fmt', 'yuvj420p', '-c:a', 'aac', '-ac', '2', input]);
  const result = await repackVideo(input, join(dir, 'output.mp4'), { statusVideo: true });
  assert.equal(result.videoMode, 'encode');
});

test('the copy flag accepts common spellings of on and nothing else', () => {
  for (const on of ['1', ' 1 ', 'true', 'TRUE', 'yes', 'On', '1\n']) assert.equal(flagEnabled(on), true, JSON.stringify(on));
  for (const off of [undefined, '', '0', 'false', 'no', 'off', '2', 'enable']) assert.equal(flagEnabled(off), false, JSON.stringify(off));
});

test('copyDecision explains why a video is or is not copied', async t => {
  const { copyDecision } = await import('../src/ffmpeg.js');
  withEnv(t, undefined);
  const fullRange = { codec_name: 'h264', profile: 'High', pix_fmt: 'yuvj420p', width: 1080, height: 1920 };
  assert.equal(copyDecision(fullRange).why, 'copy_flag_off');
  withEnv(t, 'on');
  assert.deepEqual(copyDecision(fullRange), { copy: true, why: 'h264_full_range', flag: true });
  assert.equal(copyDecision({ ...fullRange, width: 1081 }).why, 'odd_size');
  assert.equal(copyDecision({ codec_name: 'vp9', width: 2, height: 2 }).why, 'codec');
});

test('full-range SDR HEVC (yuvj420p, as WhatsApp delivers iPhone documents) is copied when enabled', async t => {
  withEnv(t, '1');
  const base = { codec_name: 'hevc', profile: 'Main', pix_fmt: 'yuvj420p', codec_tag_string: 'hvc1', color_transfer: 'bt709',
    color_range: 'pc', width: 1080, height: 1920 };
  assert.equal(compatibleHevcSdr(base), true);
  const dir = await mkdtemp(join(tmpdir(), 'shelby-hevc-fullrange-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mov');
  await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=500',
    '-t', '0.7', '-c:v', 'libx265', '-threads:v', '1', '-pix_fmt', 'yuvj420p', '-x265-params', 'pools=none:frame-threads=1:log-level=error',
    '-color_range', 'pc', '-color_trc', 'bt709', '-tag:v', 'hvc1', '-c:a', 'aac', '-ac', '2', input]);
  const result = await repackVideo(input, join(dir, 'output.mp4'), { statusVideo: true, maxOutputBytes: 150 * 1024 * 1024 });
  assert.equal(result.videoMode, 'copy');
});
