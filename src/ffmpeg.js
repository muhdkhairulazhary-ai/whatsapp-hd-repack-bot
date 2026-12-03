import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { VideoError, parseProbe, planEncode, buildFfmpegArgs } from './encode-plan.js';

export { VideoError, buildFfmpegArgs };

function abortError() {
  const error = new Error('Cancelled');
  error.name = 'AbortError';
  return error;
}

function runProcess(command, args, { timeoutMs, signal, stdoutLimit = 0 }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const child = spawn(command, args, { stdio: ['ignore', stdoutLimit ? 'pipe' : 'ignore', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer;

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      error ? reject(error) : resolve(value);
    }
    function onAbort() {
      child.kill('SIGKILL');
      finish(abortError());
    }

    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', chunk => { if (stdout.length < stdoutLimit) stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.once('error', error => finish(new Error(`${command} could not start: ${error.message}`)));
    child.once('close', code => finish(null, { code, stdout, stderr, timedOut }));
  });
}

async function probeVideo(inputPath, signal) {
  const result = await runProcess('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inputPath
  ], { timeoutMs: 15000, signal, stdoutLimit: 1_000_000 });
  if (result.timedOut) throw new VideoError('Video inspection timed out. Try a shorter video.');
  if (result.code !== 0) throw new VideoError('Could not read this video. Please send a valid MP4 or MOV file.', result.stderr.slice(-500));
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    throw new VideoError('Could not read this video. Please send a valid MP4 or MOV file.');
  }
  return parseProbe(data);
}

/**
 * Repacks `inputPath` into an MP4 (H.264 + AAC) at `outputPath`.
 * Remuxes without re-encoding when the source is already compatible.
 *
 * options: maxBytes, maxSeconds, maxLongEdge, crf, maxrate, audioBitrate,
 *          preset, threads, timeoutMs, signal
 * Returns { size, mode } where mode is 'copy' or 'encode'.
 */
export async function repackVideo(inputPath, outputPath, options) {
  const settings = { timeoutMs: 180000, ...options };
  const info = await probeVideo(inputPath, settings.signal);
  let plan = planEncode(info, settings);

  for (;;) {
    const result = await runProcess('ffmpeg', buildFfmpegArgs(inputPath, outputPath, plan, settings), {
      timeoutMs: settings.timeoutMs,
      signal: settings.signal
    });
    if (result.timedOut) throw new VideoError('Video processing timed out. Try a shorter video.');
    if (result.code === 0) break;
    if (plan.mode === 'copy') {
      // Remux failed (odd stream layout); fall back to a normal re-encode.
      plan = planEncode(info, { ...settings, allowCopy: false });
      continue;
    }
    throw new Error(`FFmpeg failed (code ${result.code}): ${result.stderr.slice(-1200)}`);
  }

  const output = await stat(outputPath);
  if (!output.size) throw new Error('FFmpeg produced an empty output file.');
  if (settings.maxBytes && output.size > settings.maxBytes) {
    throw new VideoError('Processed video is still too large to send. Try a shorter or smaller source video.');
  }
  return { size: output.size, mode: plan.mode };
}
