import path from 'node:path';
import { readdir, rm, stat } from 'node:fs/promises';

/**
 * Removes entries in `dir` that are older than `maxAgeMs`. Used at startup and
 * periodically so a crash or restart mid-job cannot leave temp files behind.
 * When `prefix` is given, only entries whose name starts with it are touched.
 */
export async function purgeStaleTemp(dir, { prefix = '', maxAgeMs = 10 * 60 * 1000, now = Date.now() } = {}) {
  let removed = 0;
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (prefix && !name.startsWith(prefix)) continue;
    const target = path.join(dir, name);
    try {
      const info = await stat(target);
      // maxAgeMs <= 0 means "remove everything"; skip the age check so a file
      // whose timestamp is slightly ahead of the clock is still removed.
      if (maxAgeMs > 0 && now - info.mtimeMs < maxAgeMs) continue;
      await rm(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Entry vanished or cannot be removed; ignore and move on.
    }
  }
  return removed;
}
