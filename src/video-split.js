import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { runTool, VideoError } from './ffmpeg.js';

export const MAX_SPLIT_PARTS = 10;

export function parseSplitSeconds(value) {
  if (value === undefined || value === null || value === '') return 0;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || (seconds > 0 && (seconds < 5 || seconds > 60))) {
    throw new Error('BOT_SPLIT_SECONDS must be 0 (off) or an integer between 5 and 60.');
  }
  return seconds;
}

export function planParts(durationSeconds, segmentSeconds, maxParts = MAX_SPLIT_PARTS) {
  if (!segmentSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= segmentSeconds) return 1;
  const parts = Math.ceil(durationSeconds / segmentSeconds);
  if (parts > maxParts) {
    throw new VideoError('validation', 'duration_limit', 'Video is too long to split.', {
      durationSeconds, limitSeconds: segmentSeconds * maxParts
    });
  }
  return parts;
}

// Cuts at keyframes without re-encoding, so it is cheap. Each part is then repacked normally.
// Returns [inputPath] when the video is not longer than segmentSeconds.
export async function splitVideo(inputPath, dir, { segmentSeconds, signal, maxParts = MAX_SPLIT_PARTS }) {
  if (!segmentSeconds) return [inputPath];
  const probed = await runTool('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-show_entries', 'format=duration', '-of', 'csv=p=0', inputPath
  ], { stage: 'validation', timeoutMs: 15_000, captureOutput: true, signal });
  const duration = Number(String(probed).trim());
  if (planParts(duration, segmentSeconds, maxParts) === 1) return [inputPath];
  await runTool('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', '-f', 'mov', '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-map_metadata', '-1',
    '-f', 'segment', '-segment_time', String(segmentSeconds), '-reset_timestamps', '1', '-segment_format', 'mp4',
    path.join(dir, 'part-%03d.mp4')
  ], { stage: 'ffmpeg', timeoutMs: 120_000, signal });
  const parts = (await readdir(dir)).filter(name => /^part-\d{3}\.mp4$/.test(name)).sort().map(name => path.join(dir, name));
  if (!parts.length) throw new VideoError('ffmpeg', 'output_invalid', 'Splitting produced no parts.');
  return parts;
}
