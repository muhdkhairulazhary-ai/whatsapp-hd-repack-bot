import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';

// Lightweight per-number usage log for monitoring who uses the bot.
// Keyed by digits-only WhatsApp number. Persisted to a JSON file so it
// survives restarts when STATS_FILE points at durable storage (e.g. a
// Render persistent disk). With no file it stays in memory only.
export function openUsage(filePath) {
  const users = new Map(); // number -> { count, bytes, first, last }
  const ready = filePath ? load() : Promise.resolve();

  async function load() {
    try {
      const raw = JSON.parse(await readFile(filePath, 'utf8'));
      for (const u of raw?.users ?? []) {
        const key = String(u?.number ?? '').replace(/\D/g, '');
        if (!key) continue;
        users.set(key, {
          count: Number(u.count) || 0,
          bytes: Number(u.bytes) || 0,
          first: Number(u.first) || 0,
          last: Number(u.last) || 0
        });
      }
    } catch {
      // No file yet, or unreadable: start empty.
    }
  }

  async function persist() {
    if (!filePath) return;
    await mkdir(path.dirname(filePath), { recursive: true }).catch(() => {});
    const body = JSON.stringify({ users: [...users.entries()].map(([number, u]) => ({ number, ...u })) });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, filePath);
  }

  return {
    ready,
    async record(number, { bytes = 0, now = Date.now() } = {}) {
      const key = String(number ?? '').replace(/\D/g, '');
      if (!key) return;
      await ready;
      const current = users.get(key) || { count: 0, bytes: 0, first: now, last: now };
      current.count += 1;
      current.bytes += Math.max(0, Math.round(Number(bytes) || 0));
      current.last = now;
      if (!current.first) current.first = now;
      users.set(key, current);
      await persist().catch(() => {});
    },
    summary({ limit = 50 } = {}) {
      return [...users.entries()]
        .map(([number, u]) => ({ number, ...u }))
        .sort((a, b) => b.last - a.last)
        .slice(0, Math.max(1, limit));
    },
    get size() { return users.size; }
  };
}
