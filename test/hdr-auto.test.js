import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { repackVideo } from '../src/ffmpeg.js';
import { createAccountStore } from '../src/shelby-accounts.js';
import { createHdrPreferences } from '../src/shelby-hdr-preferences.js';
import { commandReply } from '../src/shelby-commands.js';

const exec = promisify(execFile);

async function clip(t, { hdr, audioCodec = 'aac' }) {
  const dir = await mkdtemp(join(tmpdir(), 'shelby-hdr-auto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mov');
  const video = hdr
    ? ['-c:v', 'libx265', '-threads:v', '1', '-pix_fmt', 'yuv420p10le',
      '-x265-params', 'pools=none:frame-threads=1:log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-movflags', '+write_colr']
    : ['-c:v', 'libx264', '-threads:v', '1', '-pix_fmt', 'yuv420p'];
  await exec('ffmpeg', ['-v', 'error', '-filter_threads', '1', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '0.7', ...video, '-c:a', audioCodec, '-ac', '2', input]);
  return { input, output: join(dir, 'output.mp4') };
}

test('auto keeps a compatible HDR source as HDR', async t => {
  const { input, output } = await clip(t, { hdr: true });
  const result = await repackVideo(input, output, { statusVideo: true, preserveHdr: 'auto' });
  assert.equal(result.hdrPreserved, true);
  assert.equal(result.videoMode, 'copy');
});

test('auto processes an SDR source normally and reports it is not HDR', async t => {
  const { input, output } = await clip(t, { hdr: false });
  const result = await repackVideo(input, output, { statusVideo: true, preserveHdr: 'auto' });
  assert.notEqual(result.hdrPreserved, true);
  assert.equal(result.hdrSource, false);
});

test('auto falls back to the standard path for an HDR source it cannot preserve', async t => {
  const { input, output } = await clip(t, { hdr: true, audioCodec: 'ac3' });
  const result = await repackVideo(input, output, { statusVideo: true, preserveHdr: 'auto' });
  assert.notEqual(result.hdrPreserved, true);
  assert.equal(result.hdrSource, true);
  assert.equal(result.audioMode, 'encode');
});

test('on still rejects an HDR source it cannot preserve instead of falling back', async t => {
  const { input, output } = await clip(t, { hdr: true, audioCodec: 'ac3' });
  await assert.rejects(repackVideo(input, output, { statusVideo: true, preserveHdr: true }), { reason: 'hdr_unsupported' });
});

test('.hdr auto is stored, reported and survives a reopened store (local and Redis)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shelby-hdr-auto-pref-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const user = '15550000222@s.whatsapp.net';

  const local = createAccountStore(dir);
  assert.equal(await local.getHdrMode(user), 'off');
  assert.match(await commandReply('.hdr auto', user, local), /HDR Auto aktif/);
  assert.equal(await createAccountStore(dir).getHdrMode(user), 'auto');
  assert.equal(await local.getHdr(user), false);
  assert.match(await commandReply('.hdr', user, local), /HDR Auto aktif/);
  assert.match(await commandReply('.hdr on', user, local), /HDR Preserve \(Beta\) aktif/);
  assert.equal(await local.getHdrMode(user), 'on');
  assert.match(await commandReply('.hdr off', user, local), /dimatikan/);
  assert.equal(await local.getHdrMode(user), 'off');
  assert.match(await commandReply('.hdr maybe', user, local), /\.hdr auto/);

  const properties = new Map();
  const env = { BAILEYS_AUTH_REDIS_URL: 'https://redis.example.test', BAILEYS_AUTH_REDIS_TOKEN: 'fixture',
    BAILEYS_AUTH_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };
  const command = async ([verb, key, value]) => {
    if (verb === 'SET') return properties.set(key, value);
    if (verb === 'DEL') return properties.delete(key);
    return properties.get(key);
  };
  const remote = createAccountStore(dir, createHdrPreferences(env, command));
  await remote.setHdrMode(user, 'auto');
  const reopened = createAccountStore(dir, createHdrPreferences(env, command));
  assert.equal(await reopened.getHdrMode(user), 'auto');
  assert.equal(await reopened.getHdr(user), false);
  await reopened.setHdrMode(user, 'on');
  assert.equal(await reopened.getHdr(user), true);
  await reopened.setHdrMode(user, 'off');
  assert.equal(await reopened.getHdrMode(user), 'off');
});
