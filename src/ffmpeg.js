import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { createFfmpegProgressReader } from './ffmpeg-progress.js';
import { createStderrDiagnostics, describeFfmpegInput } from './ffmpeg-diagnostics.js';
import { planHevcSize } from './video-size.js';
import { config } from './config.js';
import { DOWNSCALED_TRANSCODE_HEADROOM, HIGH_RES_TRANSCODE_HEADROOM, mediaMemoryLimit, unreclaimableMemory, memorySnapshot, timeStage } from './runtime-diagnostics.js';

export class VideoError extends Error {
  constructor(stage, reason, message, details = {}) {
    super(message);
    this.stage = stage;
    this.reason = reason;
    this.details = details;
  }
}

export function buildFfmpegArgs(inputPath, outputPath) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=w='min(${config.videoMaxWidth},iw)':h='min(${config.videoMaxWidth},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(config.videoCrf),
    '-maxrate', config.videoMaxrate, '-bufsize', '3600k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', config.videoAudioBitrate, '-ac', '2', '-ar', '44100',
    '-movflags', '+faststart', '-threads', '2', outputPath
  ];
}

const H264_PROFILES = new Set(['Baseline', 'Constrained Baseline', 'Main', 'High']);

function rotation(video) {
  return video.side_data_list?.find(data => Number.isFinite(data.rotation))?.rotation ?? 0;
}

export function standardRotation(video) {
  const matrix = video.side_data_list?.find(data => data.displaymatrix)?.displaymatrix;
  if (!matrix) return rotation(video) === 0;
  const values = matrix.trim().split('\n').flatMap(line => line.split(':')[1]?.trim().split(/\s+/).map(Number) ?? []);
  const [a, b, x, c, d, y, u, v, w] = values;
  // u and v are the translation that moves a rotated frame back into view. iPhone portrait
  // video stores it (e.g. 2160 << 16 for -90 degrees); it does not change the picture.
  return values.length === 9 && x === 0 && y === 0 && Number.isFinite(u) && Number.isFinite(v) && w === 1073741824 &&
    ((b === 0 && c === 0 && a === d && Math.abs(a) === 65536) ||
     (a === 0 && d === 0 && b === -c && Math.abs(b) === 65536));
}

function compatibleVideo(video) {
  return video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && H264_PROFILES.has(video.profile) &&
    video.width % 2 === 0 && video.height % 2 === 0 && standardRotation(video) &&
    (!video.field_order || ['progressive', 'unknown'].includes(video.field_order));
}

// Opt-in (BOT_COPY_HEVC_SDR=1): an 8-bit SDR HEVC video (the iPhone default) is
// copied as it is instead of re-encoded to H.264, like HDR Preserve does for HDR.
// Much faster on a small CPU and identical in quality. HDR and Dolby Vision
// sources are excluded here; they keep their own paths.
const SDR_TRANSFERS = new Set([undefined, '', 'unknown', 'bt709', 'bt470bg', 'smpte170m', 'iec61966-2-1']);
// Accepts 1, true, yes or on (any case, surrounding spaces ignored).
export function flagEnabled(value) { return /^(1|true|yes|on)$/i.test(String(value ?? '').trim()); }
function hevcSdrCopyEnabled() { return flagEnabled(process.env.BOT_COPY_HEVC_SDR); }
export function compatibleHevcSdr(video) {
  return video?.codec_name === 'hevc' && video.profile === 'Main' && ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) &&
    /^(hvc1|hev1)$/.test(video.codec_tag_string || '') && SDR_TRANSFERS.has(video.color_transfer) &&
    !(video.side_data_list ?? []).some(side => /dovi|dolby vision/i.test(side.side_data_type || '')) &&
    video.width % 2 === 0 && video.height % 2 === 0 && standardRotation(video) &&
    (!video.field_order || ['progressive', 'unknown'].includes(video.field_order));
}
// Same option: H.264 in full range (yuvj420p, colour range "pc"), which iPhone exports
// and some apps produce, is copied too instead of re-encoded only for its range flag.
export function compatibleFullRangeH264(video) {
  return compatibleVideo({ ...video, pix_fmt: video?.pix_fmt === 'yuvj420p' ? 'yuv420p' : video?.pix_fmt }) &&
    video.pix_fmt === 'yuvj420p';
}
// Why a video is not copied, for logs only. Values are coarse labels, never paths or names.
export function copyDecision(video) {
  const flag = hevcSdrCopyEnabled();
  if (compatibleVideo(video)) return { copy: true, why: 'h264_compatible', flag };
  if (flag && compatibleHevcSdr(video)) return { copy: true, why: 'hevc_sdr', flag };
  if (flag && compatibleFullRangeH264(video)) return { copy: true, why: 'h264_full_range', flag };
  const v = video ?? {};
  const why = !['h264', 'hevc'].includes(v.codec_name) ? 'codec' :
    v.width % 2 || v.height % 2 ? 'odd_size' :
    !standardRotation(v) ? 'rotation' :
    v.field_order && !['progressive', 'unknown'].includes(v.field_order) ? 'interlaced' :
    v.codec_name === 'hevc' && hdrTransfers.has(v.color_transfer) ? 'hdr_transfer' :
    !flag ? 'copy_flag_off' :
    v.codec_name === 'h264' ? 'h264_profile_or_pixel_format' : 'hevc_profile_pixel_format_or_tag';
  return { copy: false, why, flag, codec: v.codec_name, profile: v.profile, pixelFormat: v.pix_fmt,
    tag: v.codec_tag_string, transfer: v.color_transfer, range: v.color_range };
}
const copyableVideo = video => compatibleVideo(video) ||
  (hevcSdrCopyEnabled() && (compatibleHevcSdr(video) || compatibleFullRangeH264(video)));

function compatibleAudio(audio) {
  return audio?.codec_name === 'aac' && audio.profile === 'LC' && [1, 2].includes(audio.channels);
}

// HEVC sources use a fast preset to stay inside the CPU and memory budget. BOT_X264_PRESET can
// trade time for quality (superfast is about 1.6x slower than ultrafast, veryfast about 2x).
const HEVC_PRESETS = new Set(['ultrafast', 'superfast', 'veryfast']);
export function hevcPreset(value = process.env.BOT_X264_PRESET) {
  const preset = String(value ?? '').trim().toLowerCase();
  return HEVC_PRESETS.has(preset) ? preset : 'ultrafast';
}

// Even frame size that fits inside 1920x1080 in the source's own orientation, or null when the
// source already fits or has non-square pixels (scaling those would change the verified aspect).
export function downscaleTarget(video) {
  const long = Math.max(video.width, video.height);
  const short = Math.min(video.width, video.height);
  const sar = video.sample_aspect_ratio;
  if (!(long > 1920 || short > 1080) || (sar && sar !== 'N/A' && sar !== '1:1')) return null;
  const factor = Math.min(1920 / long, 1080 / short);
  const even = value => Math.max(2, Math.round(value * factor / 2) * 2);
  return { width: even(video.width), height: even(video.height) };
}

function buildStatusArgs(inputPath, outputPath, { duration, video, audio }, fallback = false, sizePlan, scaleTo) {
  const copyVideo = !fallback && copyableVideo(video);
  const copyAudio = !fallback && compatibleAudio(audio);
  const hevc = video.codec_name === 'hevc';
  const keepMatrix = !fallback && standardRotation(video);
  const oddSize = video.width % 2 || video.height % 2;
  // scaleTo is in coded orientation; without -noautorotate the frames reach the filter already rotated.
  const turned = scaleTo && !keepMatrix && Math.abs(rotation(video)) % 180 === 90;
  const scaled = scaleTo && (turned ? { width: scaleTo.height, height: scaleTo.width } : scaleTo);
  return {
    videoMode: copyVideo ? 'copy' : 'encode',
    audioMode: copyAudio ? 'copy' : audio ? 'encode' : 'silence',
    args: [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-filter_threads', '1', '-threads', '1', '-protocol_whitelist', 'file', '-f', 'mov',
      ...(keepMatrix ? ['-noautorotate'] : []), '-i', inputPath,
      ...(!audio ? ['-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=44100:cl=stereo'] : []),
      '-map', `0:${video.index}`, '-map', audio ? `0:${audio.index}` : '1:a:0',
      ...(copyVideo ? ['-c:v', 'copy', ...(hevc ? ['-tag:v', 'hvc1'] : [])] : [
        '-c:v', 'libx264', '-preset', hevc ? hevcPreset() : 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
        ...(sizePlan ? ['-maxrate:v', `${sizePlan.videoKbps}k`, '-bufsize:v', `${sizePlan.bufferKbits}k`] : []),
        ...(scaled ? ['-vf', `scale=${scaled.width}:${scaled.height}:flags=bicubic,setsar=1`]
          : oddSize ? ['-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2'] : []),
        '-fps_mode:v', 'passthrough', '-enc_time_base:v', '-1',
        '-threads:v', '1', '-x264-params', hevc ? 'rc-lookahead=0:sync-lookahead=0:deblock=1,0,0:aq-mode=1' : 'rc-lookahead=8:sync-lookahead=0'
      ]),
      ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '44100', '-threads:a', '1']),
      '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', outputPath
    ]
  };
}

function ffmpegProgress(stream, onProgress, intervalMs, stallMs, onStall) {
  const started = performance.now();
  let advancedAt = started;
  let frames = 0;
  let timeMs = 0;
  const reader = createFfmpegProgressReader();
  stream.on('data', chunk => {
    reader.feed(chunk);
    const sample = reader.snapshot();
    if (sample.frames > frames || sample.outputTimeMs > timeMs) {
      advancedAt = performance.now();
      frames = Math.max(frames, sample.frames ?? 0);
      timeMs = Math.max(timeMs, sample.outputTimeMs ?? 0);
    }
  });
  return setInterval(() => {
    const now = performance.now();
    const sample = reader.snapshot();
    if (stallMs && now - advancedAt >= stallMs) onStall();
    onProgress?.({ stage: 'ffmpeg', elapsedMs: Math.round(now - started), ...sample });
  }, intervalMs);
}

function abortSource(signal) {
  return signal.reason === 'shutdown' || signal.reason === 'job_deadline' ? signal.reason : 'cancelled';
}

export function runTool(command, args, { stage, timeoutMs, captureOutput = false, hashOutput = false, signal, env = process.env, onProgress, stallMs, progressIntervalMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const stopSource = abortSource(signal);
      reject(new VideoError(stage, stopSource === 'job_deadline' ? 'timeout' : stopSource,
        'Media processing was stopped.', { stopSource }));
      return;
    }
    const oomBefore = stage === 'ffmpeg' ? memorySnapshot().oomKills : undefined;
    const child = spawn(command, args, {
      env, stdio: ['ignore', captureOutput || hashOutput ? 'pipe' : 'ignore', 'pipe', (onProgress || stallMs) ? 'pipe' : 'ignore']
    });
    let stdout = '';
    const digest = hashOutput && createHash('sha256');
    const stderr = createStderrDiagnostics();
    let stopSource;
    let spawnError;
    const stop = source => {
      if (stopSource) return;
      stopSource = source;
      child.kill('SIGKILL');
    };
    const progress = (onProgress || stallMs) && ffmpegProgress(child.stdio[3], onProgress, progressIntervalMs,
      stallMs, () => stop('ffmpeg_stall'));
    const abort = () => stop(abortSource(signal));
    const timer = setTimeout(() => stop(stage === 'ffmpeg' ? 'ffmpeg_deadline' : 'tool_deadline'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });

    child.stdout?.on('data', chunk => {
      if (digest) digest.update(chunk);
      else stdout = (stdout + chunk).slice(0, 32768);
    });
    child.stderr.on('data', chunk => stderr.observe(chunk));
    child.once('error', error => { spawnError = error; });
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      clearInterval(progress);
      signal?.removeEventListener('abort', abort);
      const details = { exitCode, signal: exitSignal, ...stderr.summary() };
      if (stopSource) {
        reject(new VideoError(stage, ['shutdown', 'cancelled'].includes(stopSource) ? stopSource : 'timeout',
          `${command} was stopped.`, { ...details, stopSource }));
      } else if (stderr.has('memory_allocation') || spawnError?.code === 'ENOMEM') {
        reject(new VideoError(stage, 'memory_exhausted', `${command} ran out of memory.`, details));
      } else if (stderr.has('disk_full') || spawnError?.code === 'ENOSPC') {
        reject(new VideoError(stage, 'disk_full', 'Temporary storage is full.', details));
      } else if (spawnError) {
        reject(new VideoError(stage, 'tool_start_failed', `${command} could not start.`, details));
      } else if (exitSignal) {
        const oomKillObserved = exitSignal === 'SIGKILL' && oomBefore !== undefined && memorySnapshot().oomKills > oomBefore;
        const reason = ['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL', 'SIGFPE'].includes(exitSignal) ? 'tool_crashed' : 'tool_terminated';
        reject(new VideoError(stage, reason, `${command} was terminated.`, { ...details, oomKillObserved }));
      } else if (exitCode !== 0) {
        const reason = stage === 'image' ? 'image_conversion_failed'
          : stage === 'verification' ? 'output_invalid'
          : stage === 'validation' ? 'unsupported_video'
          : stderr.has('decoder_unavailable') ? 'decoder_unavailable' : 'encode_failed';
        reject(new VideoError(stage, reason, `${command} failed with exit code ${exitCode}.`, details));
      } else {
        resolve(digest ? digest.digest('hex') : stdout);
      }
    });
  });
}

async function probeVideo(inputPath, statusVideo, signal, stage = 'validation', hdr = false) {
  const entries = statusVideo
    ? 'format=duration,bit_rate:format_tags=major_brand:stream=index,codec_type,codec_name,codec_tag_string,profile,pix_fmt,color_transfer,width,height,avg_frame_rate,r_frame_rate,bit_rate,channels,start_time,duration,field_order,sample_aspect_ratio:stream_disposition=attached_pic:stream_side_data=rotation,displaymatrix,side_data_type'
    : 'format=duration';
  const output = await runTool('ffprobe', [
    '-v', 'error', ...(statusVideo ? ['-threads', '1', '-protocol_whitelist', 'file', '-f', 'mov'] : []),
    '-show_entries', hdr ? entries + ':stream=color_space,color_primaries,color_range,chroma_location,sample_rate,channel_layout,extradata_hash:stream_side_data' : entries,
    ...(hdr ? ['-show_data_hash', 'sha256'] : []), '-of', 'json', inputPath
  ], { stage, timeoutMs: 15_000, captureOutput: true, signal });
  let metadata;
  try {
    metadata = JSON.parse(output);
  } catch {
    throw new VideoError(stage, stage === 'verification' ? 'output_invalid' : 'unsupported_video', 'Could not read video metadata.');
  }
  const duration = Number(metadata.format?.duration);
  const streams = metadata.streams || [];
  const brand = metadata.format?.tags?.major_brand || '';
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audioTracks = streams.filter(stream => stream.codec_type === 'audio');
  const recognizedAudio = track => track?.codec_name && !['unknown', 'none'].includes(track.codec_name);
  const firstAudio = audioTracks[0];
  // Some iPhone MOVs offer both a spatial track and an AAC stereo track.
  // If FFmpeg cannot identify the first codec, map a recognized alternative.
  const audio = recognizedAudio(firstAudio) ? firstAudio :
    audioTracks.find(compatibleAudio) ?? audioTracks.find(recognizedAudio) ?? firstAudio;
  if (!Number.isFinite(duration) || duration <= 0 || (statusVideo &&
      (/^(3g|mj2)/i.test(brand) || !video?.width || !video?.height))) {
    throw new VideoError(stage, stage === 'verification' ? 'output_invalid' : 'unsupported_video', 'Unsupported or damaged video.');
  }
  return { duration, video, audio, brand, bitRate: Number(metadata.format?.bit_rate) || null };
}

function mediaMetrics({ duration, video, audio, bitRate }, bytes) {
  const fps = [video.avg_frame_rate, video.r_frame_rate].find(rate =>
    typeof rate === 'string' && /^[1-9][0-9]*\/[1-9][0-9]*$/.test(rate)
  ) ?? null;
  const sideways = Math.abs(rotation(video) % 180) === 90;
  return {
    width: sideways ? video.height : video.width,
    height: sideways ? video.width : video.height,
    fps, bytes, durationSeconds: duration, bitrateBps: bitRate,
    videoBitrateBps: Number(video.bit_rate) || null,
    videoCodec: video.codec_name, audioCodec: audio?.codec_name ?? null
  };
}

export function verifyStatusVideo(input, output, preserveMatrix, audioEncoded = false) {
  const actual = mediaMetrics(output, 0);
  const expected = mediaMetrics(input, 0);
  const startOffset = source => Number(source.audio?.start_time) - Number(source.video.start_time);
  const relativeOffset = Math.abs(startOffset(input) - startOffset(output));
  const videoDuration = source => Number(source.video.duration);
  const durationError = Math.abs(videoDuration(input) - videoDuration(output));
  const audioDurationError = Math.abs(Number(input.audio?.duration) - Number(output.audio?.duration));
  const fps = value => {
    const [top, bottom] = value?.split('/').map(Number) ?? [];
    return top / bottom;
  };
  const inputFps = fps(expected.fps);
  const outputFps = fps(actual.fps);
  const tolerance = Math.max(0.1, 1 / (inputFps || 25));
  // Re-encoding audio changes encoder priming and padding; HE-AAC (SBR) sources from
  // iPhone screen recordings and other apps can end ~0.1 s off after decoding to AAC-LC.
  const audioTolerance = audioEncoded ? Math.max(tolerance, 0.35) : tolerance;
  // Older ffmpeg (5.1 on Render) drops the HE-AAC decoder delay at the start: the
  // re-encoded audio then begins up to ~0.15 s later but keeps its timestamps and ends
  // where the source ends, so sync is intact. Allow that start gap only when the audio
  // still ends in the same place; a genuine shift moves the end too.
  const audioEnd = source => Number(source.audio?.start_time) + Number(source.audio?.duration) - Number(source.video.start_time);
  const endError = Math.abs(audioEnd(input) - audioEnd(output));
  const offsetTolerance = audioEncoded && Number.isFinite(endError) && endError <= tolerance ? audioTolerance : tolerance;
  const aspect = ({ video }) => video.sample_aspect_ratio === 'N/A' || !video.sample_aspect_ratio ? '1:1' : video.sample_aspect_ratio;
  const sideways = Math.abs((rotation(input.video) - rotation(output.video)) % 180) === 90;
  const expectedSar = sideways ? aspect(input).split(':').reverse().join(':') : aspect(input);
  const normalizeRotation = angle => (angle % 360 + 360) % 360;
  const outputRotation = normalizeRotation(rotation(output.video));
  if (!/^(isom|mp4)/.test(output.brand) || !copyableVideo(output.video) || !compatibleAudio(output.audio) ||
      actual.width !== expected.width + expected.width % 2 || actual.height !== expected.height + expected.height % 2 ||
      outputRotation !== (preserveMatrix ? normalizeRotation(rotation(input.video)) : 0) ||
      aspect(output) !== expectedSar ||
      (Number.isFinite(relativeOffset) && relativeOffset > offsetTolerance) ||
      (Number.isFinite(durationError) && durationError > tolerance) ||
      (Number.isFinite(audioDurationError) && audioDurationError > audioTolerance) ||
      (Number.isFinite(inputFps) && Number.isFinite(outputFps) && Math.abs(inputFps - outputFps) > inputFps * 0.02)) {
    // Numbers only, so the log says which check failed without describing the video's content.
    const round = value => Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
    throw new VideoError('verification', 'output_invalid', 'MP4 output failed compatibility checks.', {
      check: {
        brand: /^(isom|mp4)/.test(output.brand), videoCodec: copyableVideo(output.video), audioCodec: compatibleAudio(output.audio),
        size: actual.width === expected.width + expected.width % 2 && actual.height === expected.height + expected.height % 2,
        rotation: outputRotation === (preserveMatrix ? normalizeRotation(rotation(input.video)) : 0), aspect: aspect(output) === expectedSar,
        offset: round(relativeOffset), audioEnd: round(endError), videoDuration: round(durationError), audioDuration: round(audioDurationError),
        fps: [round(inputFps), round(outputFps)], tolerance: round(tolerance), audioTolerance: round(audioTolerance)
      }
    });
  }
}

const hdrTransfers = new Set(['arib-std-b67', 'smpte2084']);
const dolbyVisionRecords = video =>
  (video.side_data_list ?? []).filter(side => /dovi|dolby vision/i.test(side.side_data_type || ''));
const dolbyVision = video => /^(dvhe|dvh1)$/.test(video.codec_tag_string) || dolbyVisionRecords(video).length > 0;

// Dolby Vision profile 8 with a cross-compatible base layer: 8.4 (HLG, iPhone) or 8.1 (HDR10/PQ,
// many Android phones). Players without Dolby Vision show the HLG or HDR10 base layer.
function compatibleDolbyVision8(video) {
  const [record, extra] = dolbyVisionRecords(video);
  const compatibility = { 4: 'arib-std-b67', 1: 'smpte2084' }[record?.dv_bl_signal_compatibility_id];
  return record?.side_data_type === 'DOVI configuration record' && !extra &&
    Boolean(compatibility) && video.color_transfer === compatibility && record.dv_profile === 8 &&
    record.rpu_present_flag === 1 && record.bl_present_flag === 1 && record.el_present_flag === 0;
}

function isHdrCandidate(video) {
  return dolbyVision(video) || hdrTransfers.has(video.color_transfer) ||
    (video.profile === 'Main 10' && (!video.color_transfer || video.color_transfer === 'unknown'));
}

function hdrPacketFingerprint(file, track, signal) {
  // Packet hashes cover the Dolby Vision RPU and other embedded HEVC metadata.
  // Timing and AAC priming are compared without decoding any frames. Per-packet duration_time is
  // left out: pts and dts of every packet already pin the timing, and the MP4 muxer recomputes the
  // duration of the last packet (iPhone MOV audio 0.017846 s became 0.018503 s with identical bytes).
  return runTool('ffprobe', [
    '-v', 'error', '-threads', '1', '-protocol_whitelist', 'file', '-f', 'mov',
    '-select_streams', String(track.index), '-show_packets', '-show_data_hash', 'sha256',
    '-show_entries', 'packet=pts_time,dts_time,data_hash:packet_side_data=side_data_type,skip_samples,discard_padding', '-of', 'compact=p=0', file
  ], { stage: 'verification', timeoutMs: 30_000, hashOutput: true, signal });
}

// Every reason this source cannot be copied as HDR, for the log; empty when it can. Audio that
// is not AAC-LC stereo no longer blocks the copy: it is re-encoded while the video stays untouched.
export function hdrRemuxBlockers(video, audio) {
  const blockers = [];
  if (video.codec_name !== 'hevc') blockers.push('codec');
  // 8-bit HEVC (Main) tagged HLG/PQ comes from apps that export HDR-tagged video; copying it keeps
  // exactly what the sender made, where re-encoding would turn it into SDR H.264.
  const depth = { 'Main 10': 'yuv420p10le', Main: 'yuv420p' }[video.profile];
  if (!depth) blockers.push('profile');
  if (video.pix_fmt !== (depth ?? 'yuv420p10le')) blockers.push('pix_fmt');
  if (!hdrTransfers.has(video.color_transfer)) blockers.push('transfer');
  if (video.color_primaries !== 'bt2020') blockers.push('primaries');
  if (!['bt2020nc', 'bt2020c'].includes(video.color_space)) blockers.push('matrix');
  if (!/^(hvc1|hev1)$/.test(video.codec_tag_string)) blockers.push('tag');
  if (!standardRotation(video)) blockers.push('rotation');
  if (dolbyVision(video) && !compatibleDolbyVision8(video)) blockers.push('dolby_vision_profile');
  if (audio && !compatibleAudio(audio) && (!audio.codec_name || ['unknown', 'none'].includes(audio.codec_name))) blockers.push('audio_unreadable');
  return blockers;
}

function hdrRemuxCompatible(video, audio) {
  return hdrRemuxBlockers(video, audio).length === 0;
}

async function remuxHdr(inputPath, outputPath, input, { signal, convert, onVideoStage, onStage, inputBytes, maxOutputBytes }) {
  const { video, audio } = input;
  const hasDolbyVision = dolbyVision(video);
  const copyAudio = !audio || compatibleAudio(audio);
  if (!hdrRemuxCompatible(video, audio)) {
    throw new VideoError('validation', 'hdr_unsupported', 'HDR preservation requires a compatible Main 10 HLG, HDR10 or Dolby Vision 8.1/8.4 source.');
  }
  onVideoStage?.({ stage: 'attempt', videoMode: 'copy', durationSeconds: input.duration, attempt: 1,
    ...mediaMetrics(input, inputBytes) });
  await convert([
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1', '-protocol_whitelist', 'file',
    '-copyts', '-f', 'mov', '-noautorotate', '-i', inputPath, '-map', `0:${video.index}`,
    ...(audio ? ['-map', `0:${audio.index}`] : []), '-c', 'copy', '-tag:v', video.codec_tag_string,
    ...(copyAudio ? [] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000', '-threads:a', '1']),
    // FFmpeg's MP4 muxer omits the Dolby Vision configuration record by default.
    ...(hasDolbyVision ? ['-strict', 'unofficial'] : []),
    '-avoid_negative_ts', 'disabled', '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart+write_colr', outputPath
  ]);
  onVideoStage?.({ stage: 'validating' });
  return timeStage('verification', onStage, async () => {
    const output = await stat(outputPath);
    if (output.size > (maxOutputBytes ?? 200_000_000)) {
      throw new VideoError('verification', 'output_limit', 'HDR output exceeds the upload size limit.',
        { outputBytes: output.size, limitBytes: maxOutputBytes ?? 200_000_000 });
    }
    const actual = await probeVideo(outputPath, true, signal, 'verification', true);
    const fields = ['codec_name', 'codec_tag_string', 'profile', 'pix_fmt', 'width', 'height', 'avg_frame_rate',
      'r_frame_rate', 'color_primaries', 'color_transfer', 'color_space', 'color_range', 'chroma_location',
      'sample_aspect_ratio', 'start_time', 'duration', 'extradata_hash'];
    const audioFields = ['codec_name', 'profile', 'sample_rate', 'channels', 'channel_layout', 'extradata_hash'];
    const streamSideData = stream => [...(stream.side_data_list ?? [])].sort(
      (a, b) => a.side_data_type.localeCompare(b.side_data_type)
    );
    // The failed check goes in the log, so a video that falls back to SDR says why.
    const mismatched = check => new VideoError('verification', 'hdr_metadata_changed', 'Could not verify lossless HDR output.', { check });
    const changed = fields.filter(key => video[key] !== actual.video[key]);
    if (!/^(isom|mp4)/.test(actual.brand)) throw mismatched('brand');
    if (!actual.video.extradata_hash) throw mismatched('extradata');
    if (changed.length) throw mismatched(`video:${changed.join(',')}`);
    if (!isDeepStrictEqual(streamSideData(video), streamSideData(actual.video))) throw mismatched('side_data');
    if (hasDolbyVision && !compatibleDolbyVision8(actual.video)) throw mismatched('dolby_vision');
    if (Boolean(audio) !== Boolean(actual.audio)) throw mismatched('audio_track');
    if (audio && copyAudio && audioFields.some(key => audio[key] !== actual.audio[key])) throw mismatched('audio_fields');
    if (audio && !copyAudio) {
      // Re-encoded audio: AAC-LC stereo that still spans the source, as on the standard path.
      const end = track => Number(track.start_time) + Number(track.duration);
      if (!compatibleAudio(actual.audio) || Math.abs(end(audio) - end(actual.audio)) > 0.35 ||
          Math.abs(Number(audio.start_time) - Number(actual.audio.start_time)) > 0.35) throw mismatched('audio_encoded');
    }
    for (const [before, after] of [[video, actual.video], ...(audio && copyAudio ? [[audio, actual.audio]] : [])]) {
      const hash = await hdrPacketFingerprint(inputPath, before, signal);
      if (hash !== await hdrPacketFingerprint(outputPath, after, signal)) throw mismatched(before === video ? 'video_packets' : 'audio_packets');
    }
    return {
      videoMode: 'copy', audioMode: audio ? (copyAudio ? 'copy' : 'encode') : 'none', hdrPreserved: true,
      input: mediaMetrics(input, inputBytes ?? (await stat(inputPath)).size),
      output: mediaMetrics(actual, output.size)
    };
  });
}

export async function repackVideo(inputPath, outputPath, {
  statusVideo = false, preserveHdr = false, signal, onProgress, onStage, inputBytes, readMemory = memorySnapshot, maxOutputBytes, onSizePlan, onVideoStage
} = {}) {
  const input = await timeStage('ffprobe', onStage, () => probeVideo(inputPath, statusVideo, signal, 'validation', preserveHdr && statusVideo));
  const maxSeconds = statusVideo ? Math.min(config.maxVideoSeconds, 60) : config.maxVideoSeconds;
  if (input.duration > maxSeconds) {
    throw new VideoError('validation', 'duration_limit', `This video is longer than the ${maxSeconds}-second limit.`, {
      durationSeconds: input.duration, limitSeconds: maxSeconds
    });
  }

  let encodingMs = 0;
  async function convert(args, encoding = false) {
    const remaining = Math.floor(config.ffmpegTimeoutMs - encodingMs);
    if (remaining <= 0) throw new VideoError('ffmpeg', 'timeout', 'Encoder time budget exhausted.', { stopSource: 'ffmpeg_deadline' });
    const started = performance.now();
    const stallMs = encoding ? 120_000 : undefined;
    const ffmpegArgs = onProgress || stallMs ? ['-progress', 'pipe:3', '-stats_period', '15', '-nostats', ...args] : args;
    try {
      await timeStage('ffmpeg', onStage, () =>
        runTool('ffmpeg', ffmpegArgs, { stage: 'ffmpeg', timeoutMs: remaining, signal, onProgress, stallMs }));
    } finally {
      encodingMs += performance.now() - started;
    }
  }

  const hdrSource = isHdrCandidate(input.video);
  if (statusVideo && preserveHdr && hdrSource) {
    // 'auto' keeps HDR only when the source can be remuxed and verified, otherwise it falls through
    // to the standard SDR-safe path so the user still gets a video.
    if (preserveHdr !== 'auto') {
      return remuxHdr(inputPath, outputPath, input, { signal, convert, onVideoStage, onStage, inputBytes, maxOutputBytes });
    }
    const blockers = hdrRemuxBlockers(input.video, input.audio);
    if (!blockers.length) {
      try {
        return await remuxHdr(inputPath, outputPath, input, { signal, convert, onVideoStage, onStage, inputBytes, maxOutputBytes });
      } catch (error) {
        if (!(error instanceof VideoError) || !['hdr_metadata_changed', 'hdr_unsupported'].includes(error.reason)) throw error;
        onVideoStage?.({ stage: 'hdr_fallback', reason: error.reason, check: error.details?.check });
      }
    } else {
      onVideoStage?.({ stage: 'hdr_fallback', reason: 'hdr_unsupported', blockers });
    }
  }

  if (statusVideo) {
    const budget = input.video.codec_name === 'hevc' && maxOutputBytes !== undefined
      ? { ...input, maxBytes: maxOutputBytes } : null;
    if (budget && (input.video.width % 2 || input.video.height % 2)) {
      throw new VideoError('validation', 'unsupported_video', 'HEVC dimensions must be even to preserve geometry without padding.');
    }
    let sizePlan;
    let scaleTo;
    let attempt = 0;
    function checkCancellation() {
      if (signal?.aborted) {
        const source = abortSource(signal);
        throw new VideoError('ffmpeg', source === 'job_deadline' ? 'timeout' : source, 'Media processing was stopped.', { stopSource: source });
      }
    }
    async function produce(fallback, retryKbps) {
      checkCancellation();
      const initial = buildStatusArgs(inputPath, outputPath, input, fallback);
      const { videoMode, audioMode } = initial;

      // The single-threaded UHD HEVC benchmark alone reached 583 MiB.
      // Check immediately before encoding, including after a failed remux. When full
      // resolution does not fit, encode at 1080p instead of failing the job.
      if (videoMode === 'encode' && !scaleTo && input.video.width * input.video.height > 1920 * 1080) {
        const memory = readMemory();
        const limit = mediaMemoryLimit(memory);
        const used = unreclaimableMemory(memory);
        const available = Math.max(0, limit - used);
        if (available < HIGH_RES_TRANSCODE_HEADROOM) {
          const target = downscaleTarget(input.video);
          if (!target || available < DOWNSCALED_TRANSCODE_HEADROOM) {
            throw new VideoError('validation', 'video_memory_budget', 'High-resolution transcode exceeds safe memory budget.', {
              width: input.video.width, height: input.video.height, memoryLimitBytes: limit,
              availableBytes: available, requiredBytes: target ? DOWNSCALED_TRANSCODE_HEADROOM : HIGH_RES_TRANSCODE_HEADROOM
            });
          }
          scaleTo = target;
          onVideoStage?.({ stage: 'downscale', from: { width: input.video.width, height: input.video.height },
            to: target, availableBytes: available });
        }
      }
      const encoded = scaleTo ? { ...input, video: { ...input.video, ...scaleTo } } : input;
      if (budget) {
        sizePlan = planHevcSize({ ...budget, video: encoded.video }, retryKbps);
        if (sizePlan.videoKbps < sizePlan.minimumKbps) {
          throw new VideoError('validation', 'size_quality_limit', 'The size budget is too low for this frame size and rate.', {
            limitBytes: maxOutputBytes, minimumVideoKbps: sizePlan.minimumKbps
          });
        }
        onSizePlan?.(sizePlan);
      }
      const args = sizePlan || scaleTo ? buildStatusArgs(inputPath, outputPath, input, fallback, sizePlan, scaleTo).args : initial.args;
      onVideoStage?.({ stage: 'attempt', videoMode, durationSeconds: input.duration, attempt: ++attempt,
        ...mediaMetrics(input, inputBytes), hdrSource: isHdrCandidate(input.video),
        copyDecision: fallback ? { copy: false, why: 'retry_after_failed_copy' } : copyDecision(input.video) });
      try {
        await convert(args, videoMode === 'encode');
      } catch (error) {
        if (error instanceof VideoError) {
          error.details.input = describeFfmpegInput(input, { videoMode, audioMode, videoKbps: sizePlan?.videoKbps });
        }
        throw error;
      }
      onVideoStage?.({ stage: 'validating' });
      return timeStage('verification', onStage, async () => {
        const output = await stat(outputPath);
        if (maxOutputBytes !== undefined && output.size > maxOutputBytes) {
          throw new VideoError('verification', 'output_limit', 'Output exceeds the upload size limit.', {
            outputBytes: output.size, limitBytes: maxOutputBytes
          });
        }
        if (!output.size) throw new VideoError('verification', 'output_invalid', 'Empty output.');
        const metadata = await probeVideo(outputPath, true, signal, 'verification');
        verifyStatusVideo(encoded, metadata, !fallback && standardRotation(input.video), audioMode === 'encode');
        return {
          videoMode, audioMode, hdrSource, ...(scaleTo && { downscaled: scaleTo }),
          input: mediaMetrics(input, inputBytes ?? (await stat(inputPath)).size),
          output: mediaMetrics(metadata, output.size)
        };
      });
    }
    try {
      return await produce(false);
    } catch (error) {
      checkCancellation();
      if (budget && error.reason === 'output_limit') {
        const lowerKbps = Math.floor(sizePlan.videoKbps *
          Math.min(0.85, 0.90 * maxOutputBytes / error.details.outputBytes));
        if (lowerKbps < sizePlan.minimumKbps) {
          throw new VideoError('verification', 'size_quality_limit', 'Cannot retry without crossing the quality floor.', error.details);
        }
        return produce(false, lowerKbps);
      }
      // Retry only when a copied track or preserved rotation could be at fault.
      const videoCopy = copyableVideo(input.video);
      const canRepair = error.reason === 'encode_failed' ? videoCopy :
        error.reason === 'output_invalid' && (videoCopy || compatibleAudio(input.audio) || rotation(input.video));
      if (!canRepair) throw error;
      return produce(true);
    }
  }
  await convert(buildFfmpegArgs(inputPath, outputPath));
  const output = await stat(outputPath);
  if (!output.size) throw new VideoError('ffmpeg', 'empty_output', 'FFmpeg produced an empty output file.');
  if (output.size > config.maxOutputBytes) {
    throw new VideoError('ffmpeg', 'output_limit', 'Processed video is still too large to send.', {
      outputBytes: output.size, limitBytes: config.maxOutputBytes
    });
  }
  return output.size;
}
