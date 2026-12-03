// Optional override of the WhatsApp Web version that Baileys announces.
//
// WhatsApp can close new connections with status 405 ("connection failure")
// when the version bundled with the pinned Baileys release is too old. By
// default nothing changes and the bundled version is used. Two opt-in
// settings exist:
//   BAILEYS_WA_VERSION=2,3000,1027934701   use exactly this version
//   BAILEYS_FETCH_LATEST_VERSION=1         look up the latest version at startup
// If both are set the fixed version wins. A failed lookup falls back to the
// bundled version and never stops the bot from starting.

const VERSION_PATTERN = /^\s*(\d{1,9})\s*[.,]\s*(\d{1,9})\s*[.,]\s*(\d{1,12})\s*$/;

/** '2,3000,1027934701' or '2.3000.1027934701' -> [2, 3000, 1027934701]; otherwise undefined. */
export function parseWaVersion(value) {
  const match = VERSION_PATTERN.exec(String(value ?? ''));
  return match ? match.slice(1).map(Number) : undefined;
}

function validVersion(version) {
  return Array.isArray(version) && version.length === 3 &&
    version.every(part => Number.isSafeInteger(part) && part >= 0) && version[0] > 0;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Returns a [major, minor, patch] version to pass to Baileys, or undefined to keep its default. */
export async function resolveWaVersion({ env = process.env, fetchLatest, log, timeoutMs = 5000 } = {}) {
  const fixed = env.BAILEYS_WA_VERSION?.trim();
  if (fixed) {
    const version = parseWaVersion(fixed);
    if (version) {
      log?.info?.({ source: 'env', version: version.join('.') }, 'Using configured WhatsApp Web version');
      return version;
    }
    log?.warn?.({ reason: 'invalid_wa_version' },
      'BAILEYS_WA_VERSION ignored: expected three numbers such as 2,3000,1027934701');
  }

  if (env.BAILEYS_FETCH_LATEST_VERSION === '1') {
    if (typeof fetchLatest !== 'function') {
      log?.warn?.({ reason: 'fetch_latest_unavailable' }, 'This Baileys build cannot look up the latest WhatsApp Web version');
      return undefined;
    }
    try {
      const result = await withTimeout(Promise.resolve().then(() => fetchLatest()), timeoutMs);
      if (result?.isLatest !== false && validVersion(result?.version)) {
        log?.info?.({ source: 'latest', version: result.version.join('.') }, 'Using latest WhatsApp Web version');
        return result.version;
      }
      log?.warn?.({ reason: 'latest_version_unavailable' }, 'Could not look up the latest WhatsApp Web version; using the bundled one');
    } catch (error) {
      log?.warn?.({ reason: error?.message === 'timeout' ? 'latest_version_timeout' : 'latest_version_failed' },
        'Could not look up the latest WhatsApp Web version; using the bundled one');
    }
  }
  return undefined;
}
