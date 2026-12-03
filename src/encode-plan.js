// Pure helpers (no I/O, no config) that decide how a video is processed.
// Kept separate from ffmpeg.js so they can be unit-tested without FFmpeg.

const MIN_VIDEO_KBPS = 200;
// Container overhead and rate-control drift mean the file can land a little
// above the nominal bitrate, so only plan to use 90% of the size budget.
const SIZE_SAFETY = 0.9;
// Below this video bitrate 1080p looks blocky; drop to a lower resolution.
const LOW_BITRATE_KBPS = 2500;
const LOW_BITRATE_LONG_EDGE = 1280;

export class VideoError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'VideoError';
    this.detail = detail;
  }
}

/** '1800k' -> 1800, '4M' -> 4000, '2000000' (bits/s) -> 2000. Empty -> null. */
export function parseBitrateKbps(value) {
  if (value === undefined || value === null || value === '') return null;
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(String(value).trim());
  if (!match) throw new Error(`Invalid bitrate: ${value}`);
  const amount = Number(match[1]);
  if (!(amount > 0)) throw new Error(`Invalid bitrate: ${value}`);
  const unit = match[2].toLowerCase();
  if (unit === 'm') return amount * 1000;
  if (unit === 'k') return amount;
  return amount / 1000;
}

/** Turns ffprobe's JSON into the few facts the planner needs. */
export function parseProbe(data) {
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find(s => s.codec_type === 'audio');
  const duration = Number(data?.format?.duration ?? video?.duration);
  const width = Number(video?.width);
  const height = Number(video?.height);
  if (!video || !Number.isFinite(duration) || duration <= 0 || !(width > 0) || !(height > 0)) {
    throw new VideoError('Could not read this video. Please send a valid MP4 or MOV file.');
  }
  const size = Number(data?.format?.size);
  return {
    duration,
    sizeBytes: Number.isFinite(size) && size > 0 ? size : null,
    video: { codec: video.codec_name, pixFmt: video.pix_fmt, width, height },
    audio: audio ? { codec: audio.codec_name } : null
  };
}

/**
 * Decides between a lossless remux ('copy') and a re-encode, and for a
 * re-encode picks the highest bitrate that still fits `maxBytes`.
 *
 * options: maxBytes, maxSeconds, maxLongEdge, crf, maxrate (ceiling),
 *          audioBitrate, allowCopy
 */
export function planEncode(info, options) {
  const { duration, video, audio, sizeBytes } = info;

  if (options.maxSeconds && duration > options.maxSeconds) {
    throw new VideoError(`This video is longer than the ${options.maxSeconds}-second limit. Please send a shorter clip.`);
  }

  const longEdge = Math.max(video.width, video.height);
  const audioKbps = parseBitrateKbps(options.audioBitrate) ?? 96;

  // Already H.264 + AAC, 8-bit, within the size and resolution limits:
  // remux only, so quality is untouched and it finishes almost instantly.
  const fitsSize = !options.maxBytes || (sizeBytes !== null && sizeBytes <= options.maxBytes * 0.99);
  const canCopy = options.allowCopy !== false
    && video.codec === 'h264'
    && video.pixFmt === 'yuv420p'
    && longEdge <= options.maxLongEdge
    && (!audio || audio.codec === 'aac')
    && fitsSize;
  if (canCopy) return { mode: 'copy' };

  let maxrateKbps = parseBitrateKbps(options.maxrate);
  if (options.maxBytes) {
    const totalKbps = (options.maxBytes * 8 * SIZE_SAFETY) / duration / 1000;
    const budgetKbps = Math.floor(totalKbps - audioKbps);
    if (budgetKbps < MIN_VIDEO_KBPS) {
      throw new VideoError('This video is too long to fit the size limit, so the result would be too large to send. Please send a shorter clip.');
    }
    maxrateKbps = maxrateKbps ? Math.min(maxrateKbps, budgetKbps) : budgetKbps;
  }
  maxrateKbps = maxrateKbps ? Math.floor(maxrateKbps) : null;

  let planLongEdge = options.maxLongEdge;
  if (maxrateKbps && maxrateKbps < LOW_BITRATE_KBPS) {
    planLongEdge = Math.min(planLongEdge, LOW_BITRATE_LONG_EDGE);
  }

  return {
    mode: 'encode',
    crf: options.crf,
    maxrateKbps,
    bufsizeKbps: maxrateKbps ? maxrateKbps * 2 : null,
    longEdge: planLongEdge,
    audioKbps
  };
}

export function buildFfmpegArgs(inputPath, outputPath, plan, options = {}) {
  const common = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?'
  ];

  if (plan.mode === 'copy') {
    return [...common, '-c', 'copy', '-movflags', '+faststart', outputPath];
  }

  // Limit the LONG edge (so 9:16 portrait keeps 1080x1920 instead of being
  // squeezed to 720p), never upscale, keep aspect ratio, force even sizes.
  const edge = plan.longEdge;
  const filter = `scale=w='if(gt(iw,ih),min(${edge},iw),-2)':h='if(gt(iw,ih),-2,min(${edge},ih))',crop=trunc(iw/2)*2:trunc(ih/2)*2`;

  return [
    ...common,
    '-vf', filter,
    '-c:v', 'libx264', '-preset', options.preset || 'veryfast',
    '-crf', String(plan.crf),
    ...(plan.maxrateKbps ? ['-maxrate', `${plan.maxrateKbps}k`, '-bufsize', `${plan.bufsizeKbps}k`] : []),
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, '-ac', '2', '-ar', '44100',
    '-movflags', '+faststart',
    '-threads', String(options.threads || 2),
    outputPath
  ];
}
