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

async function clip(t, { hdr, audioCodec = 'aac', primaries = 'bt2020', pixFmt = 'yuv420p10le' }) {
  const dir = await mkdtemp(join(tmpdir(), 'shelby-hdr-auto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mov');
  const video = hdr
    ? ['-c:v', 'libx265', '-threads:v', '1', '-pix_fmt', pixFmt,
      '-x265-params', `pools=none:frame-threads=1:log-level=error:colorprim=${primaries}:transfer=arib-std-b67:colormatrix=bt2020nc`,
      '-color_primaries', primaries, '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-movflags', '+write_colr']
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

test('HDR with audio that is not AAC-LC keeps the video copied and re-encodes only the audio', async t => {
  const { input, output } = await clip(t, { hdr: true, audioCodec: 'ac3' });
  for (const mode of ['auto', true]) {
    const result = await repackVideo(input, output, { statusVideo: true, preserveHdr: mode,
      readMemory() { assert.fail('the video must not be re-encoded'); } });
    assert.equal(result.hdrPreserved, true);
    assert.equal(result.videoMode, 'copy');
    assert.equal(result.audioMode, 'encode');
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,profile,color_transfer', '-of', 'json', output]);
    const streams = JSON.parse(stdout).streams;
    assert.equal(streams[0].color_transfer, 'arib-std-b67');
    assert.equal(streams[1].codec_name, 'aac');
    assert.equal(streams[1].profile, 'LC');
  }
});

test('8-bit HEVC tagged HLG (as exported by editing apps) is copied as-is instead of re-encoded to SDR', async t => {
  const { input, output } = await clip(t, { hdr: true, pixFmt: 'yuv420p' });
  const result = await repackVideo(input, output, { statusVideo: true, preserveHdr: 'auto',
    readMemory() { assert.fail('the video must not be re-encoded'); } });
  assert.equal(result.hdrPreserved, true);
  assert.equal(result.videoMode, 'copy');
  assert.equal(result.audioMode, 'copy');
});

test('auto falls back to the standard path for an HDR source it cannot preserve, and says why', async t => {
  const { input, output } = await clip(t, { hdr: true, primaries: 'bt709' });
  const fallbacks = [];
  const result = await repackVideo(input, output, { statusVideo: true, preserveHdr: 'auto',
    onVideoStage: update => { if (update.stage === 'hdr_fallback') fallbacks.push(update); } });
  assert.notEqual(result.hdrPreserved, true);
  assert.equal(result.hdrSource, true);
  assert.deepEqual(fallbacks, [{ stage: 'hdr_fallback', reason: 'hdr_unsupported', blockers: ['primaries'] }]);
});

test('on still rejects an HDR source it cannot preserve instead of falling back', async t => {
  const { input, output } = await clip(t, { hdr: true, primaries: 'bt709' });
  await assert.rejects(repackVideo(input, output, { statusVideo: true, preserveHdr: true }), { reason: 'hdr_unsupported' });
});

test('hdrRemuxBlockers accepts Dolby Vision 8.1 on PQ and 8.4 on HLG, and names what blocks the rest', async () => {
  const { hdrRemuxBlockers } = await import('../src/ffmpeg.js');
  const base = { codec_name: 'hevc', profile: 'Main 10', pix_fmt: 'yuv420p10le', color_primaries: 'bt2020',
    color_space: 'bt2020nc', codec_tag_string: 'hvc1', side_data_list: [] };
  const dv = (transfer, compatibility) => ({ ...base, color_transfer: transfer, side_data_list: [{ side_data_type: 'DOVI configuration record',
    dv_profile: 8, dv_bl_signal_compatibility_id: compatibility, rpu_present_flag: 1, bl_present_flag: 1, el_present_flag: 0 }] });
  assert.deepEqual(hdrRemuxBlockers(dv('smpte2084', 1)), []);
  assert.deepEqual(hdrRemuxBlockers(dv('arib-std-b67', 4)), []);
  assert.deepEqual(hdrRemuxBlockers(dv('arib-std-b67', 1)), ['dolby_vision_profile']);
  assert.deepEqual(hdrRemuxBlockers({ ...dv('arib-std-b67', 4), profile: 'Main', pix_fmt: 'yuv420p' }), []);
  assert.deepEqual(hdrRemuxBlockers({ ...base, color_transfer: 'arib-std-b67', profile: 'Main 10', pix_fmt: 'yuv420p' }), ['pix_fmt']);
  assert.deepEqual(hdrRemuxBlockers({ ...base, color_transfer: 'arib-std-b67', profile: 'Rext', pix_fmt: 'yuv422p10le' }), ['profile', 'pix_fmt']);
  assert.deepEqual(hdrRemuxBlockers({ ...base, color_transfer: 'smpte2084' }, { codec_name: 'ac3', channels: 6 }), []);
  assert.deepEqual(hdrRemuxBlockers({ ...base, color_transfer: 'smpte2084' }, { codec_name: 'unknown' }), ['audio_unreadable']);
  assert.deepEqual(hdrRemuxBlockers({ ...base, color_transfer: 'bt709', pix_fmt: 'yuv420p', codec_tag_string: 'dvh1' }),
    ['pix_fmt', 'transfer', 'tag', 'dolby_vision_profile']);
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
