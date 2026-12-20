import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

function readCgroup(file) {
  try {
    return readFileSync(`/sys/fs/cgroup/${file}`, 'utf8').trim();
  } catch {
    return undefined;
  }
}

const MIB = 1024 ** 2;
export const HIGH_RES_TRANSCODE_HEADROOM = 768 * MIB;
// A UHD HEVC 10-bit source decoded single-threaded and encoded at 1080p with the
// status x264 settings peaked at 229 MiB (4K60 iPhone HLG, measured with VmHWM).
export const DOWNSCALED_TRANSCODE_HEADROOM = 256 * MIB;

export function mediaMemoryLimit({ cgroupLimitBytes }) {
  // A missing or unbounded cgroup must not make a small host look unlimited.
  return Number.isSafeInteger(cgroupLimitBytes) && cgroupLimitBytes > 0 ? cgroupLimitBytes : 512 * MIB;
}

export function memorySnapshot() {
  const events = readCgroup('memory.events');
  const stat = readCgroup('memory.stat') ?? readCgroup('memory/memory.stat') ?? '';
  const number = value => /^\d+$/.test(value ?? '') ? Number(value) : undefined;
  return {
    rssBytes: process.memoryUsage.rss(),
    cgroupBytes: number(readCgroup('memory.current') ?? readCgroup('memory/memory.usage_in_bytes')),
    inactiveFileBytes: number((/^total_inactive_file (\d+)$/m.exec(stat) ?? /^inactive_file (\d+)$/m.exec(stat))?.[1]),
    // Page cache (cgroup v2 'file', v1 'total_cache'/'cache') minus tmpfs/shared memory, which cannot be dropped.
    fileCacheBytes: number((/^file (\d+)$/m.exec(stat) ?? /^total_cache (\d+)$/m.exec(stat) ?? /^cache (\d+)$/m.exec(stat))?.[1]),
    shmemBytes: number((/^shmem (\d+)$/m.exec(stat) ?? /^total_shmem (\d+)$/m.exec(stat))?.[1]),
    cgroupLimitBytes: number(readCgroup('memory.max') ?? readCgroup('memory/memory.limit_in_bytes')),
    oomEvents: number(/^oom (\d+)$/m.exec(events ?? '')?.[1]),
    oomKills: number(/^oom_kill (\d+)$/m.exec(events ?? '')?.[1])
  };
}

// Memory the container cannot give back: cgroup usage minus droppable page cache.
// A freshly downloaded video sits in the page cache at full size, and counting it
// as used made a 131 MB upload look like the server was out of memory.
export function unreclaimableMemory(memory) {
  const cache = Number.isSafeInteger(memory.fileCacheBytes)
    ? Math.max(0, memory.fileCacheBytes - (memory.shmemBytes ?? 0))
    : memory.inactiveFileBytes ?? 0;
  return Math.max(memory.rssBytes ?? 0, (memory.cgroupBytes ?? 0) - cache);
}

// File cache is reclaimable. Only use cgroup readings when a real small
// limit is known, since shared runners may report unrelated processes.
export function mediaMemoryPressure(memory) {
  const limit = memory.cgroupLimitBytes;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 512 * MIB) return false;
  return unreclaimableMemory(memory) >= 0.9 * limit;
}

export function startRuntimeMonitor({ log, connection, intervalMs = 30_000 }) {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const timer = setInterval(() => {
    const p99Ms = Math.round(histogram.percentile(99) / 1e6);
    const maxMs = Math.round(histogram.max / 1e6);
    histogram.reset();
    if (p99Ms >= 250 || maxMs >= 1000) log.warn?.({ p99Ms, maxMs }, 'Node.js event-loop delay');
    void connection.recoverClosedTransport().catch(() => log.warn?.({}, 'WhatsApp transport recovery was interrupted'));
    try { connection.revive?.(); } catch { log.warn?.({}, 'WhatsApp idle reconnect failed'); }
  }, intervalMs);
  timer.unref();
  return () => { clearInterval(timer); histogram.disable(); };
}

export async function timeStage(stage, report, operation) {
  const started = performance.now();
  let outcome = 'failed';
  try {
    const result = await operation();
    outcome = 'ok';
    return result;
  } finally {
    report?.({ stage, outcome, elapsedMs: Math.round(performance.now() - started) });
  }
}

export function createShutdown({ server, media, connection, log, snapshot = memorySnapshot }) {
  let stopping;
  return signal => {
    if (stopping) return stopping;
    const started = performance.now();
    const before = snapshot();
    log.info({ signal, ...media.snapshot(), memory: before }, 'Service shutdown started');
    server.close();
    stopping = Promise.allSettled([media.stop(), connection.stop()]).then(results => {
      const after = snapshot();
      log.info({
        signal, elapsedMs: Math.round(performance.now() - started),
        cleanupFailed: results.some(result => result.status === 'rejected'),
        memory: after, oomKillCounterChanged: before.oomKills !== undefined && after.oomKills > before.oomKills
      }, 'Service shutdown finished');
    });
    return stopping;
  };
}
