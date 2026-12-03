import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { repackVideo, VideoError } from '../src/ffmpeg.js';

const run = promisify(execFile);
const hasTools = ['ffmpeg', 'ffprobe'].every(cmd => spawnSync(cmd, ['-version']).status === 0);
const skip = hasTools ? false : 'ffmpeg/ffprobe not installed';

const options = {
  maxBytes: 16 * 1024 * 1024,
  maxSeconds: 300,
  maxLongEdge: 1920,
  crf: 23,
  maxrate: '6000k',
  audioBitrate: '96k',
  preset: 'ultrafast',
  threads: 1,
  timeoutMs: 60000
};

let dir;

async function makeVideo(name, { size, seconds = 1, vcodec = 'libx264', acodec = 'aac', fps = 10 }) {
  const file = path.join(dir, name);
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${fps}:duration=${seconds}`];
  if (acodec) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', acodec);
  args.push('-c:v', vcodec, '-pix_fmt', 'yuv420p', '-shortest', file);
  await run('ffmpeg', args);
  return file;
}

async function probe(file) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,pix_fmt,width,height',
    '-of', 'json', file
  ]);
  return JSON.parse(stdout).streams[0];
}

test.before(async () => {
  if (hasTools) dir = await mkdtemp(path.join(os.tmpdir(), 'ffmpeg-it-'));
});
test.after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('remuxes an already compatible H.264/AAC video without re-encoding', { skip }, async () => {
  const input = await makeVideo('compatible.mp4', { size: '320x240' });
  const output = path.join(dir, 'compatible-out.mp4');
  const result = await repackVideo(input, output, options);
  assert.equal(result.mode, 'copy');
  const info = await probe(output);
  assert.equal(info.codec_name, 'h264');
  assert.equal(info.width, 320);
  assert.equal(info.height, 240);
});

test('re-encodes other codecs to H.264 yuv420p and never upscales', { skip }, async () => {
  const input = await makeVideo('mpeg4.mp4', { size: '320x240', vcodec: 'mpeg4' });
  const output = path.join(dir, 'mpeg4-out.mp4');
  const result = await repackVideo(input, output, options);
  assert.equal(result.mode, 'encode');
  const info = await probe(output);
  assert.equal(info.codec_name, 'h264');
  assert.equal(info.pix_fmt, 'yuv420p');
  assert.equal(info.width, 320);
  assert.equal(info.height, 240);
});

test('portrait video is limited by its long edge, not squeezed to a square box', { skip }, async () => {
  const input = await makeVideo('portrait.mp4', { size: '720x1280' });
  const output = path.join(dir, 'portrait-out.mp4');
  const result = await repackVideo(input, output, { ...options, maxLongEdge: 640 });
  assert.equal(result.mode, 'encode');
  const info = await probe(output);
  assert.equal(info.width, 360);
  assert.equal(info.height, 640);
});

test('odd dimensions are rounded down to even numbers', { skip }, async () => {
  const input = await makeVideo('odd.mp4', { size: '321x241', vcodec: 'mpeg4' });
  const output = path.join(dir, 'odd-out.mp4');
  await repackVideo(input, output, options);
  const info = await probe(output);
  assert.equal(info.width % 2, 0);
  assert.equal(info.height % 2, 0);
});

test('video without audio is handled', { skip }, async () => {
  const input = await makeVideo('silent.mp4', { size: '320x240', vcodec: 'mpeg4', acodec: null });
  const output = path.join(dir, 'silent-out.mp4');
  const result = await repackVideo(input, output, options);
  assert.equal(result.mode, 'encode');
  assert.ok((await stat(output)).size > 0);
});

test('a file that is not a video gives a friendly error', { skip }, async () => {
  const { writeFile } = await import('node:fs/promises');
  const input = path.join(dir, 'garbage.video');
  await writeFile(input, 'this is not a video');
  await assert.rejects(repackVideo(input, path.join(dir, 'garbage-out.mp4'), options), VideoError);
});

test('a video that cannot fit the size limit is rejected before encoding', { skip }, async () => {
  const input = await makeVideo('tiny-limit.mp4', { size: '320x240', vcodec: 'mpeg4' });
  await assert.rejects(
    repackVideo(input, path.join(dir, 'tiny-limit-out.mp4'), { ...options, maxBytes: 1000 }),
    /too large/
  );
});

test('aborting stops the job', { skip }, async () => {
  const input = await makeVideo('long.mp4', { size: '640x480', vcodec: 'mpeg4', seconds: 20, fps: 25 });
  const controller = new AbortController();
  const job = repackVideo(input, path.join(dir, 'long-out.mp4'), {
    ...options, preset: 'veryfast', signal: controller.signal
  });
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(job, { name: 'AbortError' });
});
