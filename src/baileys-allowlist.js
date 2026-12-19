import { jidNormalizedUser } from '@whiskeysockets/baileys';

// Parses BOT_ALLOWED_NUMBERS ("60123456789, +60 12-345 6789, lid:123456789012345").
// Returns a Set (phone digits, or "lid:<digits>"), or null when empty (everyone allowed).
export function parseAllowedNumbers(value) {
  if (typeof value !== 'string') return null;
  const entries = [];
  for (const raw of value.split(/[,;\n]+/)) {
    const isLid = /^\s*lid:/i.test(raw);
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 6 || digits.length > 20) continue;
    if (isLid) entries.push(`lid:${digits}`);
    else if (digits.length <= 15) entries.push(digits);
  }
  return entries.length ? new Set(entries) : null;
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
// A LID can also be listed directly as "lid:<digits>". Numbers in the env list
// are owners; members added from WhatsApp (members.has) are allowed too.
export function createSenderFilter(allowed, members) {
  if (!allowed) return null;
  async function resolve(sock, key, jid) {
    const direct = phoneDigits(jid);
    if (direct) return { phone: direct };
    const lid = /^(\d+)@lid$/.exec(jid || '')?.[1];
    let phone = phoneDigits(key?.remoteJidAlt) || phoneDigits(key?.participantAlt);
    if (!phone && lid) {
      try { phone = phoneDigits(await sock?.signalRepository?.lidMapping?.getPNForLID(jid)); }
      catch { /* unresolved LID is checked by its LID only */ }
    }
    return { phone, lid };
  }
  const owner = ({ phone, lid }) => Boolean((phone && allowed.has(phone)) || (lid && allowed.has(`lid:${lid}`)));
  async function isAllowedSender(sock, key, jid) {
    const who = await resolve(sock, key, jid);
    if (owner(who)) return true;
    if (!members) return false;
    return Boolean((who.phone && await members.has(who.phone)) || (who.lid && await members.has(`lid:${who.lid}`)));
  }
  isAllowedSender.resolve = resolve;
  isAllowedSender.isOwner = async (sock, key, jid) => owner(await resolve(sock, key, jid));
  return isAllowedSender;
}
