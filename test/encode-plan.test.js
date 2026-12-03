import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VideoError,
  parseBitrateKbps,
  parseProbe,
  planEncode,
  buildFfmpegArgs
} from '../src/encode-plan.js';

const MB16 = 16 * 1024 * 1024;

const h264 = (overrides = {}) => ({
  duration: 20,
  sizeBytes: 8 * 1024 * 1024,
  video: { codec: 'h264', pixFmt: 'yuv420p', width: 1080, height: 1920 },
  audio: { codec: 'aac' },
  ...overrides
});

const botOptions = {
  maxBytes: MB16,
  maxSeconds: 300,
  maxLongEdge: 1920,
  crf: 23,
  maxrate: '6000k',
  audioBitrate: '96k'
};

test('parseBitrateKbps understands k, M and plain bits per second', () => {
  assert.equal(parseBitrateKbps('1800k'), 1800);
  assert.equal(parseBitrateKbps('4M'), 4000);
  assert.equal(parseBitrateKbps('2000000'), 2000);
  assert.equal(parseBitrateKbps(''), null);
  assert.equal(parseBitrateKbps(undefined), null);
  assert.throws(() => parseBitrateKbps('fast'), /Invalid bitrate/);
});

test('parseProbe extracts codecs, size and duration', () => {
  const info = parseProbe({
    format: { duration: '12.5', size: '3000000' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 1080, height: 1920 },
      { codec_type: 'audio', codec_name: 'aac' }
    ]
  });
  assert.equal(info.duration, 12.5);
  assert.equal(info.sizeBytes, 3000000);
  assert.equal(info.video.codec, 'h264');
  assert.deepEqual(info.audio, { codec: 'aac' });
});

test('parseProbe ignores cover art and rejects files without video', () => {
  assert.throws(() => parseProbe({
    format: { duration: '3' },
    streams: [{ codec_type: 'video', codec_name: 'mjpeg', width: 10, height: 10, disposition: { attached_pic: 1 } }]
  }), VideoError);
  assert.throws(() => parseProbe({}), VideoError);
});

test('remuxes without re-encoding when already H.264/AAC and within limits', () => {
  assert.deepEqual(planEncode(h264(), botOptions), { mode: 'copy' });
  assert.deepEqual(planEncode(h264({ audio: null }), botOptions), { mode: 'copy' });
});

test('re-encodes when the source is not compatible or too big', () => {
  const hevc = h264({ video: { codec: 'hevc', pixFmt: 'yuv420p', width: 1080, height: 1920 } });
  assert.equal(planEncode(hevc, botOptions).mode, 'encode');

  const tenBit = h264({ video: { codec: 'h264', pixFmt: 'yuv420p10le', width: 1080, height: 1920 } });
  assert.equal(planEncode(tenBit, botOptions).mode, 'encode');

  assert.equal(planEncode(h264({ audio: { codec: 'opus' } }), botOptions).mode, 'encode');
  assert.equal(planEncode(h264({ sizeBytes: 20 * 1024 * 1024 }), botOptions).mode, 'encode');
  assert.equal(planEncode(h264({ sizeBytes: null }), botOptions).mode, 'encode');
  assert.equal(planEncode(h264(), { ...botOptions, maxLongEdge: 1280 }).mode, 'encode');
  assert.equal(planEncode(h264(), { ...botOptions, allowCopy: false }).mode, 'encode');
});

test('without a size cap a compatible file is copied whatever its size', () => {
  const info = h264({ sizeBytes: 90 * 1024 * 1024 });
  assert.deepEqual(planEncode(info, { ...botOptions, maxBytes: null }), { mode: 'copy' });
});

test('video bitrate is capped to fit the size limit', () => {
  const hevc = { codec: 'hevc', pixFmt: 'yuv420p', width: 1080, height: 1920 };

  // 60 s in 16 MiB leaves ~1.9 Mbit/s for video: capped, and 1080p drops to 1280.
  const long = planEncode(h264({ duration: 60, video: hevc }), botOptions);
  assert.equal(long.mode, 'encode');
  assert.equal(long.maxrateKbps, 1917);
  assert.equal(long.bufsizeKbps, 3834);
  assert.equal(long.longEdge, 1280);

  // A 10 s clip fits at the configured ceiling and keeps full HD.
  const short = planEncode(h264({ duration: 10, video: hevc }), botOptions);
  assert.equal(short.maxrateKbps, 6000);
  assert.equal(short.longEdge, 1920);
});

test('rejects videos that are too long or cannot fit the size limit', () => {
  assert.throws(() => planEncode(h264({ duration: 301 }), botOptions), /longer than the 300-second limit/);
  const hevc = { codec: 'hevc', pixFmt: 'yuv420p', width: 1080, height: 1920 };
  assert.throws(
    () => planEncode(h264({ duration: 3000, video: hevc }), { ...botOptions, maxSeconds: null }),
    /too large/
  );
});

test('encode arguments limit the long edge, cap bitrate and keep faststart', () => {
  const plan = { mode: 'encode', crf: 23, maxrateKbps: 1917, bufsizeKbps: 3834, longEdge: 1280, audioKbps: 96 };
  const args = buildFfmpegArgs('in.mov', 'out.mp4', plan, { preset: 'veryfast', threads: 2 });
  const joined = args.join(' ');
  assert.match(joined, /if\(gt\(iw,ih\),min\(1280,iw\),-2\)/);
  assert.match(joined, /if\(gt\(iw,ih\),-2,min\(1280,ih\)\)/);
  assert.match(joined, /-crf 23/);
  assert.match(joined, /-maxrate 1917k -bufsize 3834k/);
  assert.match(joined, /-movflags \+faststart/);
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('copy arguments never touch the encoder', () => {
  const args = buildFfmpegArgs('in.mp4', 'out.mp4', { mode: 'copy' });
  assert.deepEqual(args.slice(-5), ['-c', 'copy', '-movflags', '+faststart', 'out.mp4']);
  assert.ok(!args.includes('libx264'));
});

test('no maxrate flags when there is no cap', () => {
  const plan = planEncode(h264({ video: { codec: 'vp9', pixFmt: 'yuv420p', width: 640, height: 360 } }), {
    ...botOptions, maxBytes: null, maxrate: null
  });
  assert.equal(plan.maxrateKbps, null);
  const args = buildFfmpegArgs('in.webm', 'out.mp4', plan);
  assert.ok(!args.includes('-maxrate'));
});
