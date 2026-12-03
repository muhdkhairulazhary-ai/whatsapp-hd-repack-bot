import { jidNormalizedUser } from '@whiskeysockets/baileys';

// Parses BOT_ALLOWED_NUMBERS ("60123456789, +60 12-345 6789"). Returns a Set of
// digit strings, or null when the list is empty (everyone allowed).
export function parseAllowedNumbers(value) {
  if (typeof value !== 'string') return null;
  const numbers = value.split(/[,;\n]+/).map(item => item.replace(/\D/g, '')).filter(item => item.length >= 6 && item.length <= 15);
  return numbers.length ? new Set(numbers) : null;
}

function phoneDigits(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  let normalized = jid;
  try { normalized = jidNormalizedUser(jid); } catch { /* keep raw value */ }
  const match = /^(\d+)@s\.whatsapp\.net$/.exec(normalized);
  return match ? match[1] : '';
}

// Resolves the sender's phone number from a phone JID or a LID (via the
// authenticated alternate address or Baileys' LID mapping) and checks the list.
export function createSenderFilter(allowed) {
  if (!allowed) return null;
  return async function isAllowedSender(sock, key, jid) {
    const direct = phoneDigits(jid);
    if (direct) return allowed.has(direct);
    const candidates = [phoneDigits(key?.remoteJidAlt), phoneDigits(key?.participantAlt)].filter(Boolean);
    if (!candidates.length && jid.endsWith('@lid')) {
      try {
        const mapped = await sock?.signalRepository?.lidMapping?.getPNForLID(jid);
        const digits = phoneDigits(mapped);
        if (digits) candidates.push(digits);
      } catch { /* unresolved LID is treated as not allowed */ }
    }
    return candidates.some(number => allowed.has(number));
  };
}
