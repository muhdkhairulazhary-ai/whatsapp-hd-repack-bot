import { Agent as DownloadAgent } from 'undici';
import { randomBytes } from 'node:crypto';
import { sendProcessedMedia } from './baileys-send-media.js';
import { createSenderFilter, parseAllowedNumbers } from './baileys-allowlist.js';
import { createMemberStore, parseMemberEntry } from './member-store.js';
import { createAccessRequests, parseTikTok } from './access-requests.js';
import { createJobJournal } from './job-journal.js';
import { createContactBook } from './contact-book.js';
import { createUsageStore } from './usage-store.js';
import { createCommandReceipts } from './baileys-command-receipts.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { branding, commandReply } from './shelby-commands.js';
import { detectImageFormat, processImage } from './shelby-image.js';
import { HIGH_RES_TRANSCODE_HEADROOM, mediaMemoryLimit, mediaMemoryPressure, memorySnapshot, timeStage } from './runtime-diagnostics.js';
import { createEncodingProgress, createVideoProgress } from './video-progress.js';
import { repackVideo, VideoError } from './ffmpeg.js';
import { parseSplitSeconds, splitVideo } from './video-split.js';

export const MAX_STATUS_INPUT_BYTES = 200_000_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

const unavailable = 'Perkhidmatan tidak tersedia buat sementara waktu. Sila cuba lagi.';
const userMessages = {
  hdr_unsupported: 'HDR Preserve tidak menyokong trek video atau audio ini. Hantar HEVC Main 10 HLG/HDR10 atau Dolby Vision 8.1/8.4 yang serasi atau pilih .hdr off untuk mod HD biasa.',
  hdr_metadata_changed: 'HDR tidak dapat disahkan selepas pembungkusan semula. Video tidak ditukar ke SDR.',
  hdr_preference_unavailable: 'Tetapan HDR tidak dapat dibaca buat sementara waktu. Sila cuba lagi.',
  unsupported_image: 'Format gambar tidak disokong. Sila hantar JPEG, PNG atau HEIC.',
  image_conversion_failed: 'Gambar gagal diproses. Fail mungkin rosak atau format ini tidak disokong.',
  image_pixel_limit: 'Resolusi gambar melebihi had 50 megapiksel.',
  image: 'Gambar gagal diproses. Cuba hantar fail JPEG, PNG atau HEIC lain.',
  size_quality_limit: 'Video ini tidak boleh dimuatkan dalam had saiz dengan kualiti yang sesuai. Sila potong video kepada klip yang lebih pendek.',
  output_invalid: 'Video yang diproses tidak serasi. Sila cuba fail MP4 atau MOV lain.',
  decoder_unavailable: 'Pelayan tidak dapat membaca salah satu trek video ini. Cuba eksport semula sebagai MP4 dengan audio AAC.',
  encode_failed: 'Video gagal ditukar. Cuba eksport semula sebagai MP4 atau hantar klip lain.',
  unsupported_video: 'Format video tidak disokong atau fail rosak. Sila hantar fail MP4 atau MOV.',
  timeout: 'Masa pemprosesan tamat. Sila cuba video yang lebih kecil atau pendek.',
  video_memory_budget: 'Pelayan tidak mempunyai memori mencukupi untuk menukar video beresolusi tinggi ini. Sila hantar versi 1080p.',
  memory_pressure: 'Memori pelayan hampir penuh buat sementara waktu. Sila cuba lagi kemudian.',
  memory_exhausted: 'Memori pelayan tidak mencukupi. Sila cuba video beresolusi lebih rendah.',
  tool_terminated: 'Pemprosesan video terhenti. Sila cuba video beresolusi lebih rendah.',
  disk_full: 'Storan sementara penuh. Sila cuba lagi kemudian.',
  download: 'Media gagal dimuat turun. Sila hantar semula fail.',
  upload: 'Media siap diproses tetapi gagal dihantar. Sila cuba lagi.',
  upload_size_rejected: 'WhatsApp menolak saiz media yang diproses. Sila cuba fail yang lebih kecil.',
  output_limit: 'Video yang diproses masih terlalu besar untuk dihantar. Sila cuba klip yang lebih pendek.'
};

function failureDetails(error, stage, downloadTimedOut) {
  if (error instanceof VideoError) return { stage: error.stage, reason: error.reason, ...error.details };
  let reason = 'operation_failed';
  if (downloadTimedOut || ['ETIMEDOUT', 'ECONNABORTED'].includes(error?.code)) reason = 'timeout';
  if (stage === 'upload' && (error?.response?.status === 413 || error?.output?.statusCode === 413)) reason = 'upload_size_rejected';
  if (error?.code === 'reachout_restricted') reason = 'reachout_restricted';
  if (error?.code === 'ENOMEM') reason = 'memory_exhausted';
  if (error?.code === 'ENOSPC') reason = 'disk_full';
  const statusCode = error?.response?.status ?? error?.output?.statusCode;
  return { stage, reason, ...(Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 && { statusCode }) };
}

function replyFor({ stage, reason, limitBytes, limitSeconds }) {
  if (reason === 'input_limit') return `Fail terlalu besar. Had saiz ialah ${limitBytes / 1_000_000} MB.`;
  if (reason === 'output_limit' && limitBytes) return `Media siap diproses tetapi melebihi had penghantaran bot (${limitBytes / 1_000_000} MB). Sila cuba fail yang lebih kecil.`;
  if (reason === 'duration_limit') return `Video terlalu panjang. Had tempoh ialah ${limitSeconds} saat.`;
  return userMessages[reason] || userMessages[stage] || 'Video gagal diproses. Sila cuba fail MP4 atau MOV yang lebih pendek.';
}

// A WhatsApp poll the admin created (any of its three message versions).
export function pollOf(message) {
  for (let i = 0; i < 5 && message?.ephemeralMessage; i++) message = message.ephemeralMessage.message;
  const poll = message?.pollCreationMessage || message?.pollCreationMessageV2 || message?.pollCreationMessageV3;
  if (!poll || typeof poll.name !== 'string') return undefined;
  const values = (poll.options ?? []).map(option => option?.optionName).filter(value => typeof value === 'string' && value.trim());
  return { name: poll.name, values, selectableCount: Number(poll.selectableOptionsCount) || 0 };
}

function commandText(message) {
  // Match Baileys' bounded wrapper traversal without dispatching edited messages.
  for (let i = 0; i < 5 && message?.ephemeralMessage; i++) message = message.ephemeralMessage.message;
  const text = message?.conversation || message?.extendedTextMessage?.text;
  if (typeof text === 'string') return text;
  // Only ".broadcast" is read from a poll question; other polls are not commands.
  const question = pollOf(message)?.name ?? '';
  return /^\S*broadcast\b/i.test(question.trim()) ? question : '';
}

// The admin replies ".retry" from the bot's own phone to a member's failed video.
// Returns the quoted message rebuilt as the member's original, so it can be
// downloaded again (Baileys re-requests expired media using its key).
function retryRequest(msg, text, prefix) {
  if (!msg.key?.fromMe || text.trim().toLowerCase() !== `${prefix}retry`) return undefined;
  let message = msg.message;
  for (let i = 0; i < 5 && message?.ephemeralMessage; i++) message = message.ephemeralMessage.message;
  const context = message?.extendedTextMessage?.contextInfo;
  if (!context?.stanzaId) return { invalid: true };
  const quoted = context.quotedMessage;
  const payload = quoted?.documentWithCaptionMessage?.message || quoted;
  if (!(payload?.videoMessage || payload?.documentMessage || payload?.imageMessage)) return { invalid: true };
  return {
    key: { remoteJid: msg.key.remoteJid, ...(msg.key.remoteJidAlt && { remoteJidAlt: msg.key.remoteJidAlt }),
      id: context.stanzaId, fromMe: false, ...(context.participant && { participant: context.participant }) },
    message: quoted
  };
}

export function createMessageHandler({
  downloadMediaMessage, log, privateLogger, accounts, deliveryGuard, tokenDiagnostics, studioLink, tempRoot = os.tmpdir(),
  concurrency = Number(process.env.BOT_MEDIA_CONCURRENCY ?? 1),
  queueCapacity = Number(process.env.BOT_MEDIA_QUEUE_SIZE ?? 4),
  jobTimeoutMs = Number(process.env.BOT_MEDIA_JOB_TIMEOUT_MS ?? 900_000),
  maxBytes = Number(process.env.BAILEYS_MAX_INPUT_BYTES ?? MAX_STATUS_INPUT_BYTES),
  maxOutputBytes = Number(process.env.BAILEYS_MAX_OUTPUT_BYTES ?? MAX_STATUS_INPUT_BYTES),
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
  readMemory = memorySnapshot, progressOptions, telemetry,
  allowedNumbers = process.env.BOT_ALLOWED_NUMBERS,
  splitSeconds = process.env.BOT_SPLIT_SECONDS,
  members = createMemberStore(),
  requests = createAccessRequests(),
  journal = createJobJournal(),
  resumeDelayMs = 5_000,
  contacts = createContactBook(),
  usage = createUsageStore(),
  broadcastDelay = () => 4_000 + Math.random() * 4_000
}) {
  const isAllowedSender = createSenderFilter(parseAllowedNumbers(allowedNumbers), members);
  // The last sender the allow-list turned away, so an owner can admit them with ".allow last".
  let lastDenied;
  const splitSegmentSeconds = parseSplitSeconds(splitSeconds);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_STATUS_INPUT_BYTES) {
    throw new Error(`BAILEYS_MAX_INPUT_BYTES must be an integer between 1 and ${MAX_STATUS_INPUT_BYTES}.`);
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > MAX_STATUS_INPUT_BYTES) {
    throw new Error(`BAILEYS_MAX_OUTPUT_BYTES must be an integer between 1 and ${MAX_STATUS_INPUT_BYTES}.`);
  }
  for (const [name, value, min, max] of [
    ['BOT_MEDIA_CONCURRENCY', concurrency, 1, 4],
    ['BOT_MEDIA_QUEUE_SIZE', queueCapacity, 0, 32],
    ['BOT_MEDIA_JOB_TIMEOUT_MS', jobTimeoutMs, 1000, 900_000]
  ]) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  }
  const memoryLimit = mediaMemoryLimit(readMemory());
  const workers = Math.min(concurrency, Math.max(1,
    Math.floor((memoryLimit - 128 * 1024 ** 2) / HIGH_RES_TRANSCODE_HEADROOM)));
  if (workers < concurrency) {
    log.info?.({ requestedWorkers: concurrency, workers, memoryLimitBytes: memoryLimit }, 'Media concurrency limited by memory');
  }
  const seen = new Set();
  const accepted = new Set();
  const queue = [];
  const active = new Map();
  const progressMessages = new Set();
  // Also bound jobs whose final edit is still paced after delivery.
  const progressCapacity = queueCapacity + workers + 4;
  let stopping = false;
  let lastFailure;
  const commandReceipts = createCommandReceipts();

  const sendText = (sock, jid, text) => Promise.resolve().then(() =>
    sock.sendMessage(jid, { text })).catch(() => {});

  async function lidForPhone(sock, phone) {
    const pn = `${phone}@s.whatsapp.net`;
    const digits = value => /^(\d+)(?::\d+)?@lid$/.exec(typeof value === 'string' ? value : '')?.[1];
    try {
      const mapped = digits(await sock.signalRepository?.lidMapping?.getLIDForPN?.(pn));
      if (mapped) return `lid:${mapped}`;
    } catch { /* fall through to a WhatsApp lookup */ }
    try {
      const [result] = await sock.onWhatsApp?.(pn) ?? [];
      const found = digits(result?.lid);
      if (result?.exists && found) return `lid:${found}`;
    } catch { /* the phone number alone is still stored */ }
    return undefined;
  }

  // Tell a newly allowed member they can start. Off with BOT_ALLOW_WELCOME=0, and never
  // while WhatsApp has restricted the account from reaching out.
  async function welcome(sock, target) {
    if (/^(0|false|no|off)$/i.test(process.env.BOT_ALLOW_WELCOME ?? '') || deliveryGuard?.blocked) return false;
    const p = branding.prefix;
    const text = `🎬 ${branding.name} HD Bot\n\n✅ Akses anda telah diaktifkan\nAnda kini boleh menggunakan ${branding.name} HD Bot.\n\n`
      + `📤 Hantar video sebagai Document untuk diproses dalam kualiti HD, kemudian forward ke Status.\n`
      + `⚙️ Untuk video HDR iPhone, taip ${p}hdr auto.\n\nTaip ${p}menu untuk senarai arahan.\n\n${branding.tagline}`;
    try {
      await sock.sendMessage(target, { text });
      void contacts?.touch(target).catch(() => {});
      log.info?.({ stage: 'member_welcome', outcome: 'sent' }, 'Member welcome message');
      return true;
    } catch {
      log.warn?.({ stage: 'member_welcome', outcome: 'failed' }, 'Member welcome message');
      return false;
    }
  }

  // Strangers get one reply asking them to follow on TikTok and send their username; the
  // admin is told once they have. Off with BOT_ACCESS_REQUESTS=0, capped per day, and
  // never while WhatsApp restricts the account.
  const tiktokHandle = (process.env.BOT_TIKTOK_USERNAME?.trim() || 'plushdstudio').replace(/^@/, '');
  const requestLimit = Number(process.env.BOT_ACCESS_REQUEST_DAILY ?? 30);
  const requestsOn = () => requests && isAllowedSender && !/^(0|false|no|off)$/i.test(process.env.BOT_ACCESS_REQUESTS ?? '');
  const shownEntry = entry => entry.startsWith('lid:') ? `LID …${entry.slice(-4)}` : `…${entry.slice(-4)}`;
  function ownerJids() {
    const owners = [...(parseAllowedNumbers(allowedNumbers) ?? [])];
    const phones = owners.filter(entry => !entry.startsWith('lid:')).map(entry => `${entry}@s.whatsapp.net`);
    return phones.length ? phones : owners.map(entry => `${entry.slice(4)}@lid`);
  }
  async function notifyOwners(sock, entry, tiktok) {
    const text = `🆕 Permintaan akses\n${shownEntry(entry)}\nTikTok: @${tiktok}\nhttps://www.tiktok.com/@${tiktok}\n\n`
      + `Semak dia follow @${tiktokHandle}, kemudian salin dan hantar:\n${branding.prefix}allow ${entry}`;
    for (const owner of ownerJids()) await sendText(sock, owner, text);
  }
  // Only text clearly meant for the bot starts a request: a bot command, or text naming
  // the bot or TikTok (as the website message does). Photos and videos never do, because
  // friends send those to this personal number too.
  const wantsBot = text => text.trimStart().startsWith(branding.prefix)
    || /^\s*(menu|help|ping)\b/i.test(text) || /\b(shelby|tiktok|bot)\b/i.test(text);
  async function accessRequest(sock, jid, entry, text, aliasJid) {
    if (!requestsOn() || deliveryGuard?.blocked || !entry) return;
    try {
      if (await requests.isPersonal(jid) || (aliasJid && await requests.isPersonal(aliasJid))) return;
    } catch { return; }
    const title = `🎬 ${branding.name} HD Bot`;
    const received = tiktok => `${title}\n\n✅ Permintaan diterima\nTikTok: @${tiktok}\n\n`
      + 'Admin akan semak follow anda dan aktifkan akses. Anda akan dimaklumkan di sini.';
    try {
      const pending = await requests.get(entry);
      if (!pending) {
        if (!wantsBot(text)) return;
        if (!(Number.isSafeInteger(requestLimit) && requestLimit > 0 && await requests.admit(requestLimit))) {
          log.info?.({ stage: 'access_request', outcome: 'daily_limit' }, 'Access request');
          return;
        }
        const tiktok = parseTikTok(text, { exclude: tiktokHandle });
        await requests.save(entry, { jid, at: Date.now(), ...(tiktok && { tiktok }) });
        log.info?.({ stage: 'access_request', outcome: tiktok ? 'received' : 'asked' }, 'Access request');
        if (tiktok) {
          await sendText(sock, jid, received(tiktok));
          await notifyOwners(sock, entry, tiktok);
        } else {
          await sendText(sock, jid, `${title}\n\n⏳ Akses anda belum aktif.\n\n`
            + `1️⃣ Follow TikTok: https://www.tiktok.com/@${tiktokHandle}\n`
            + '2️⃣ Balas mesej ini dengan username TikTok anda (contoh: @namaanda)\n\n'
            + 'Admin akan semak dan aktifkan akses anda.');
        }
        return;
      }
      const tiktok = !pending.tiktok && parseTikTok(text, { bare: true, exclude: tiktokHandle });
      if (!tiktok) return;
      await requests.save(entry, { ...pending, jid, tiktok });
      log.info?.({ stage: 'access_request', outcome: 'received' }, 'Access request');
      await sendText(sock, jid, received(tiktok));
      await notifyOwners(sock, entry, tiktok);
    } catch {
      log.warn?.({ stage: 'access_request', outcome: 'failed' }, 'Access request');
    }
  }

  // The chat to reach a member by: their LID when WhatsApp gave one, else their number.
  function chatFor(entry, lid) {
    const lidEntry = entry.startsWith('lid:') ? entry : lid;
    return lidEntry ? `${lidEntry.slice(4)}@lid` : `${entry}@s.whatsapp.net`;
  }

  // Tell a removed member their access has ended. Off with BOT_REMOVE_NOTICE=0, and
  // never while WhatsApp has restricted the account.
  async function farewell(sock, target) {
    if (/^(0|false|no|off)$/i.test(process.env.BOT_REMOVE_NOTICE ?? '') || deliveryGuard?.blocked) return false;
    const handle = (process.env.BOT_TIKTOK_USERNAME?.trim() || 'plushdstudio').replace(/^@/, '');
    const text = `🎬 ${branding.name} HD Bot\n\n⛔ Akses anda telah ditamatkan\nAnda tidak lagi boleh menggunakan ${branding.name} HD Bot.\n\n`
      + `Untuk minta akses semula, pastikan anda follow TikTok @${handle} dan hantar ${branding.prefix}menu di sini.`;
    try {
      await sock.sendMessage(target, { text });
      log.info?.({ stage: 'member_farewell', outcome: 'sent' }, 'Member removal notice');
      return true;
    } catch {
      log.warn?.({ stage: 'member_farewell', outcome: 'failed' }, 'Member removal notice');
      return false;
    }
  }

  async function memberReply(sock, key, jid, action, argument) {
    const p = branding.prefix;
    if (!isAllowedSender) return 'Senarai nombor tidak aktif, jadi semua orang boleh guna bot. Set BOT_ALLOWED_NUMBERS dahulu.';
    if (!(await isAllowedSender.isOwner(sock, key, jid))) return 'Arahan ini untuk admin sahaja.';
    if (!members) return 'Tambah ahli dari WhatsApp perlukan Redis (BAILEYS_AUTH_REDIS_URL, BAILEYS_AUTH_REDIS_TOKEN, BAILEYS_AUTH_ENCRYPTION_KEY).';
    if (action === 'pending') {
      if (!requests) return 'Senarai permintaan perlukan Redis.';
      const list = await requests.list();
      if (!list.length) return 'Tiada permintaan akses yang menunggu.';
      return `⏳ Menunggu kelulusan (${list.length}):\n\n` + list.map((item, i) =>
        `${i + 1}. ${shownEntry(item.entry)} · ${item.tiktok ? `@${item.tiktok}` : 'belum beri TikTok'}\n   ${p}allow ${item.entry}`).join('\n\n')
        + `\n\nTolak dengan ${p}remove <nombor>.`;
    }
    if (action === 'members') {
      const { tagged, plain } = await members.summary();
      const total = tagged.length + plain.length;
      if (!total) return `Tiada ahli lagi. Guna ${p}allow 0123456789 untuk tambah.`;
      let n = 0;
      const lines = [`👥 Ahli ${branding.name} HD Bot · ${total}`];
      if (tagged.length) {
        lines.push('', `🎵 Ada TikTok (${tagged.length})`);
        for (const item of tagged) lines.push(`${++n}. @${item.tiktok} · ${item.labels.join(' / ')}`);
      }
      if (plain.length) {
        lines.push('', `📵 Belum ada TikTok (${plain.length})`);
        for (const label of plain) lines.push(`${++n}. ${label}`);
      }
      lines.push('', '━━━━━━━━━━', `✏️ Letak TikTok: ${p}allow 01xxxxxxxx @nama`, `🗑️ Buang: ${p}remove @nama  atau  ${p}remove 01xxxxxxxx`);
      return lines.join('\n');
    }
    // ".allow 0123 @nama" tags the member with a TikTok username; ".remove @nama" removes by it.
    const tagMatch = /(?:^|\s)@([A-Za-z0-9_.]{2,24})(?=\s|$)/.exec(argument);
    const tagged = tagMatch?.[1].toLowerCase();
    if (tagMatch) argument = argument.replace(tagMatch[0], ' ').trim();
    if (action === 'remove' && tagged && !argument) {
      const gone = await members.removeByTikTok(tagged);
      if (!gone.length) return `Tiada ahli dengan TikTok @${tagged}.`;
      const chats = contacts ? await contacts.findByTikTok(tagged).catch(() => []) : [];
      let told = false;
      for (const chat of chats) told = await farewell(sock, chat) || told;
      return `🗑️ @${tagged} dibuang (${gone.join(' / ')}).${told ? ' Dia telah dimaklumkan.' : ''}`;
    }
    let entry;
    if (action === 'allow' && /^last$/i.test(argument)) {
      if (!lastDenied?.entry || Date.now() - lastDenied.at > 15 * 60_000) {
        return `Tiada mesej ditolak dalam 15 minit lepas. Minta dia hantar ${p}menu dulu, kemudian taip ${p}allow last.`;
      }
      entry = lastDenied.entry;
    } else {
      entry = parseMemberEntry(argument);
      // A bare LID typed without "lid:" (as copied from the request notice) would be
      // stored as a phone number that never matches. Treat it as a LID when a request
      // or recent message came from that LID, or when it is too long for a phone number
      // here (LIDs are 14-15 digits; Malaysian numbers with 60 are 11-12).
      const digits = String(argument).replace(/\D/g, '');
      if (entry && !entry.startsWith('lid:') && /^[1-9]\d{5,19}$/.test(digits) && digits === entry) {
        const asLid = `lid:${digits}`;
        const known = lastDenied?.entry === asLid || (requests && await requests.get(asLid).catch(() => undefined));
        if (known || digits.length >= 14) {
          entry = asLid;
          // Clear a phone-number entry an earlier ".allow <LID>" may have stored by mistake.
          await members.remove(digits).catch(() => false);
        }
      }
    }
    if (!entry) return `Gunakan ${p}${action} 60123456789, ${p}${action} lid:123456789012345` + (action === 'allow' ? ` atau ${p}allow last.` : '.');
    const shown = entry.startsWith('lid:') ? `LID …${entry.slice(-4)}` : `…${entry.slice(-4)}`;
    // WhatsApp often delivers a member's messages from their LID, which Baileys
    // cannot always map back to the phone number. Store the LID as well.
    const lid = entry.startsWith('lid:') ? undefined : await lidForPhone(sock, entry);
    if (action === 'allow') {
      const pending = requests && (await requests.get(entry).catch(() => undefined)
        || (lid && await requests.get(lid).catch(() => undefined)));
      const deniedJid = pending?.jid
        || (lastDenied?.entry === entry || (lid && lastDenied?.entry === lid) ? lastDenied.jid : undefined);
      if (requests) {
        await requests.remove(entry).catch(() => {});
        if (lid) await requests.remove(lid).catch(() => {});
      }
      const added = await members.add(entry);
      const addedLid = lid ? await members.add(lid) : false;
      const tiktok = tagged || pending?.tiktok;
      if (tiktok) {
        await members.setTikTok(entry, tiktok);
        if (lid) await members.setTikTok(lid, tiktok);
      }
      if (lastDenied?.entry === entry || (lid && lastDenied?.entry === lid)) lastDenied = undefined;
      if (!added && !addedLid) {
        if (tagged) void contacts?.tag(deniedJid || chatFor(entry, lid), tagged).catch(() => {});
        return tagged ? `${shown} memang sudah ahli. TikTok ditetapkan: @${tagged}.` : `${shown} memang sudah ahli.`;
      }
      const target = deniedJid || chatFor(entry, lid);
      if (tiktok) void contacts?.tag(target, tiktok).catch(() => {});
      const welcomed = await welcome(sock, target);
      const note = welcomed ? ' Mesej alu-aluan telah dihantar kepadanya.' : '';
      const named = tiktok ? ` (@${tiktok})` : '';
      return lid || entry.startsWith('lid:') || deniedJid ? `✅ ${shown}${named} ditambah. Dia boleh guna bot sekarang.${note}`
        : `✅ ${shown}${named} ditambah.${note} Kalau dia masih tiada balasan, minta dia hantar ${p}menu dan taip ${p}allow last.`;
    }
    const removed = await members.remove(entry);
    const removedLid = lid ? await members.remove(lid) : false;
    const dropped = requests ? (await requests.remove(entry).catch(() => false)) || (lid ? await requests.remove(lid).catch(() => false) : false) : false;
    if (!removed && !removedLid && dropped) return `🗑️ Permintaan ${shown} ditolak.`;
    if (!removed && !removedLid) return `${shown} bukan ahli tambahan.`;
    const told = await farewell(sock, chatFor(entry, lid));
    return `🗑️ ${shown} dibuang.${told ? ' Dia telah dimaklumkan.' : ''}`;
  }

  async function accountAddress(sock, key, jid) {
    if (!accounts?.get || !jid.endsWith('@lid')) return jid;
    // Prefer an existing LID account. Preserve a legacy PN account only when
    // the authenticated stanza or Baileys' native mapping provides that alias.
    const alias = key?.remoteJidAlt || await sock.signalRepository?.lidMapping?.getPNForLID(jid);
    const pn = typeof alias === 'string' ? jidNormalizedUser(alias) : '';
    if (!/^\d+@s\.whatsapp\.net$/.test(pn)) return jid;
    const current = await accounts.get(jid);
    if (current.registeredAt || current.videos || current.images) return jid;
    const legacy = await accounts.get(pn);
    return legacy.registeredAt || legacy.videos || legacy.images ? pn : jid;
  }

  function observe(jid, kind, media) {
    if (!telemetry) return;
    try {
      const job = telemetry.start(jid, kind, Number(media.fileLength));
      const record = (method, ...values) => {
        try { job[method](...values); } catch { /* Keep telemetry outside media delivery. */ }
      };
      return {
        update: patch => record('update', patch),
        finish: (result, error) => record('finish', result, error),
        discard: () => record('discard')
      };
    } catch { return undefined; }
  }

  function mediaKind(payload) {
    const document = payload.documentMessage;
    const mime = document?.mimetype || '';
    const filename = document?.fileName || '';
    let kind = payload.imageMessage ? 'image' : payload.videoMessage ? 'video' : 'document';
    if (document && (/^image\//i.test(mime) || /\.(jpe?g|png|hei[cf])$/i.test(filename))) kind = 'image';
    if (document && (/^video\//i.test(mime) || /\.(mp4|mov)$/i.test(filename))) kind = 'video';
    return kind;
  }

  // Tell everyone still waiting where they now stand.
  function announcePositions() {
    queue.forEach((job, index) => job.progress?.queuePosition?.(index + 1));
  }

  // Queues a media job and records it in the journal, so a restart can resume it.
  // Resolves when the job has finished; undefined when it was not queued.
  async function enqueue({ sock, jid, msg, media, kind, key, record }) {
    if (active.size >= workers && queue.length >= queueCapacity) {
      await sendText(sock, jid, '⏳ Barisan pemprosesan penuh. Sila hantar semula fail sebentar lagi.');
      if (record) await journal?.remove(record.id).catch(() => {});
      return undefined;
    }
    const waiting = active.size >= workers;
    const position = waiting ? queue.length + 1 : undefined;
    let progress;
    if (kind === 'video' && !(Number(media.fileLength) > maxBytes) && progressMessages.size < progressCapacity) {
      progress = createVideoProgress({
        ...progressOptions,
        title: `${branding.name} HD Bot`,
        initialStage: waiting ? 'queued' : 'downloading',
        initialPosition: position,
        send: message => sock.sendMessage(jid, message),
        onClose: () => progressMessages.delete(progress),
        onFailedEdit: detail => {
          if (!stopping) void sendText(sock, jid, `❌ ${detail}`);
        }
      });
      progressMessages.add(progress);
    }
    if (key) accepted.add(key);
    const entry = record ?? { id: key || `${jid}:${msg.key?.id ?? randomBytes(6).toString('hex')}`, jid,
      msg: { key: msg.key, message: msg.message }, kind, at: Date.now(), resumes: 0 };
    if (journal) await journal.save(entry.id, entry).catch(() => log.warn?.({ stage: 'journal', outcome: 'save_failed' }, 'Media job journal'));
    const done = new Promise(resolve => queue.push({ sock, jid, msg, media, kind, key, done: resolve, progress,
      journalId: journal && entry.id, observation: observe(jid, kind, media) }));
    pump();
    if (waiting && !progress) await sendText(sock, jid, `⏳ Fail anda dalam barisan pemprosesan (nombor ${position}).`);
    return done;
  }

  // After a restart, pick up the jobs the previous process accepted but did not finish.
  // A job resumed twice already (it may be what crashed the bot), or older than
  // 30 minutes, is dropped with a message asking the member to send it again.
  let resumed = false;
  async function resume(sock) {
    if (resumed || !journal) return;
    resumed = true;
    let records;
    try { records = await journal.list(); } catch { return; }
    if (!records.length) return;
    log.info?.({ stage: 'resume', jobs: records.length }, 'Resuming interrupted media jobs');
    const waits = [];
    for (const record of records) {
      if (stopping) break;
      const content = record.msg.message?.ephemeralMessage?.message || record.msg.message || {};
      const payload = content.documentWithCaptionMessage?.message || content;
      const media = payload.videoMessage || payload.imageMessage || payload.documentMessage;
      const stale = Date.now() - record.at > 30 * 60_000;
      if (!media || stale || record.resumes >= 2) {
        await journal.remove(record.id).catch(() => {});
        log.info?.({ stage: 'resume', outcome: !media ? 'unreadable' : stale ? 'stale' : 'gave_up' }, 'Interrupted media job dropped');
        if (media) await sendText(sock, record.jid, `🎬 ${branding.name} HD Bot\n\n⚠️ Video anda tidak sempat diproses kerana gangguan pada pelayan. Sila hantar semula.`);
        continue;
      }
      const next = { ...record, resumes: record.resumes + 1 };
      if (record.id) {
        seen.add(record.id);
        if (seen.size > 2048) seen.delete(seen.values().next().value);
      }
      await sendText(sock, record.jid, `🎬 ${branding.name} HD Bot\n\n🔄 Pelayan baru dimulakan semula. Video anda sedang diproses semula, tidak perlu hantar lagi.`);
      const job = await enqueue({ sock, jid: record.jid, msg: record.msg, media, kind: record.kind || mediaKind(payload),
        key: record.id, record: next });
      if (job) waits.push(job);
    }
    log.info?.({ stage: 'resume', outcome: 'queued', jobs: waits.length }, 'Interrupted media jobs queued');
    await Promise.all(waits);
  }

  // ---------------- Admin: .users ----------------
  // The sender as the member list knows them: phone number when WhatsApp reveals it, else "lid:<id>".
  async function senderEntry(sock, key, jid) {
    if (isAllowedSender) {
      const who = await isAllowedSender.resolve(sock, key, jid);
      return who.phone || (who.lid && `lid:${who.lid}`);
    }
    const user = String(jid).split('@')[0].split(':')[0];
    return /@lid$/.test(jid) ? `lid:${user}` : user;
  }
  const MONTHS = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis'];
  const myDate = (ms, withTime) => {
    const d = new Date(ms + 8 * 3_600_000);
    const date = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
    return withTime ? `${date} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` : date;
  };
  const size = b => b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`;
  async function usersReply() {
    if (!usage) return 'Statistik pengguna perlukan Redis (BAILEYS_AUTH_REDIS_URL, BAILEYS_AUTH_REDIS_TOKEN, BAILEYS_AUTH_ENCRYPTION_KEY).';
    const users = await usage.list();
    if (!users.length) return 'Belum ada rekod pengguna. Rekod bermula dari video atau gambar pertama yang berjaya selepas ciri ini aktif.';
    const totals = users.reduce((sum, user) => ({ videos: sum.videos + user.videos, images: sum.images + user.images, bytes: sum.bytes + user.bytes }),
      { videos: 0, images: 0, bytes: 0 });
    const lines = [`👥 Pengguna ${branding.name} HD Bot · ${users.length}`,
      `Jumlah: ${totals.videos} video · ${totals.images} gambar · ${size(totals.bytes)}`, ''];
    const shown = users.slice(0, 40);
    for (const [i, user] of shown.entries()) {
      const tiktok = members ? await members.tiktokOf(user.entry).catch(() => undefined) : undefined;
      const who = user.entry.startsWith('lid:') ? `ID ${user.entry.slice(4)}` : user.entry;
      const counts = [user.videos && `${user.videos} video`, user.images && `${user.images} gambar`].filter(Boolean).join(' · ');
      lines.push(`${i + 1}. ${who}${tiktok ? ` · @${tiktok}` : ''}`,
        `   ${counts} · ${size(user.bytes)}`,
        `   Pertama ${myDate(user.first)} · Terakhir ${myDate(user.last, true)}`);
    }
    if (users.length > shown.length) lines.push('', `…dan ${users.length - shown.length} lagi.`);
    return lines.join('\n');
  }

  // ---------------- Admin: .stats and .broadcast ----------------
  const bootedAt = Date.now();
  // Since this process started; .stats prefers the dashboard history when it is configured.
  const counters = {
    ok: 0, failed: 0, durationMs: 0, reasons: new Map(),
    record(success, ms, reason) {
      if (success) this.ok++; else this.failed++;
      this.durationMs += Math.max(0, ms);
      if (!success && reason) this.reasons.set(reason, (this.reasons.get(reason) ?? 0) + 1);
    }
  };
  const failureLabels = {
    input_limit: 'Fail terlalu besar', output_limit: 'Hasil terlalu besar', size_quality_limit: 'Hasil terlalu besar',
    video_memory_budget: 'Memori tidak cukup', memory_pressure: 'Memori tidak cukup', memory_exhausted: 'Memori tidak cukup',
    timeout: 'Tamat masa', unsupported_video: 'Format tidak disokong', unsupported_image: 'Format tidak disokong',
    download: 'Gagal muat turun', upload: 'Gagal hantar', upload_size_rejected: 'Gagal hantar',
    hdr_unsupported: 'HDR tidak dapat dikekalkan', hdr_metadata_changed: 'HDR tidak dapat dikekalkan',
    reachout_restricted: 'WhatsApp hadkan akaun', duration_limit: 'Video terlalu panjang'
  };
  const myDay = ms => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
  const span = ms => {
    const minutes = Math.floor(ms / 60_000);
    return minutes >= 1440 ? `${Math.floor(minutes / 1440)}h ${Math.floor(minutes % 1440 / 60)}j`
      : minutes >= 60 ? `${Math.floor(minutes / 60)}j ${minutes % 60}m` : `${minutes}m`;
  };
  const seconds = ms => `${Math.round(ms / 1000)}s`;
  const reasonLines = reasons => [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([reason, count]) => `• ${failureLabels[reason] || 'Lain-lain'} ×${count}`);

  async function statsReply() {
    const lines = [`📊 Statistik ${branding.name} HD Bot`];
    let history;
    try { history = await telemetry?.read?.(); } catch { history = undefined; }
    if (history?.jobs) {
      const now = Date.now();
      const today = myDay(now);
      const summarize = jobs => ({ ok: jobs.filter(job => job.result === 'success').length,
        failed: jobs.filter(job => job.result === 'failed').length,
        averageMs: jobs.length ? jobs.reduce((sum, job) => sum + (job.durationMs || 0), 0) / jobs.length : 0 });
      const todayJobs = history.jobs.filter(job => myDay(job.finishedAt) === today);
      const weekJobs = history.jobs.filter(job => job.finishedAt >= now - 7 * 86_400_000);
      const d = summarize(todayJobs);
      const w = summarize(weekJobs);
      const o = history.overview ?? {};
      lines.push('', '📅 Hari ini', `✅ ${d.ok} berjaya · ❌ ${d.failed} gagal`);
      if (todayJobs.length) lines.push(`⏱️ Purata ${seconds(d.averageMs)} setiap fail`);
      lines.push('', `📆 7 hari: ✅ ${w.ok} · ❌ ${w.failed}`);
      if (Number.isFinite(o.success)) lines.push(`🗓️ 30 hari: ✅ ${o.success} · ❌ ${o.failed ?? 0}`);
      if (Number.isFinite(o.copy) || Number.isFinite(o.encode)) {
        lines.push(`⚡ Salin terus ${o.copy ?? 0} · 🔁 Ditukar ${o.encode ?? 0} (30 hari)`);
      }
      if (Number.isFinite(o.activeToday)) lines.push(`👤 Pengguna aktif: hari ini ${o.activeToday} · 7 hari ${o.activeWeek ?? 0}`);
      const reasons = new Map();
      for (const job of weekJobs) if (job.result === 'failed') reasons.set(job.error, (reasons.get(job.error) ?? 0) + 1);
      if (reasons.size) lines.push('', '❌ Punca gagal (7 hari)', ...reasonLines(reasons));
    } else {
      const total = counters.ok + counters.failed;
      lines.push('', `📅 Sejak bot dihidupkan (${span(Date.now() - bootedAt)} lalu)`,
        `✅ ${counters.ok} berjaya · ❌ ${counters.failed} gagal`);
      if (total) lines.push(`⏱️ Purata ${seconds(counters.durationMs / total)} setiap fail`);
      if (counters.reasons.size) lines.push('', '❌ Punca gagal', ...reasonLines(counters.reasons));
    }
    lines.push('', `⚙️ Sekarang: ${active.size} diproses · ${queue.length} menunggu`);
    try {
      const waiting = requests ? (await requests.list()).length : 0;
      if (requests) lines.push(`⏳ Menunggu kelulusan: ${waiting}`);
    } catch { /* optional */ }
    try {
      if (members) {
        const { tagged, plain } = await members.summary();
        lines.push(`👥 Ahli: ${tagged.length + plain.length}`);
      }
    } catch { /* optional */ }
    lines.push(`🔄 Bot hidup sejak ${span(Date.now() - bootedAt)} lalu`);
    return lines.join('\n');
  }

  const ownerCache = new Map();
  async function ownerChat(sock, key, jid) {
    if (!isAllowedSender) return false;
    if (!ownerCache.has(jid)) ownerCache.set(jid, await isAllowedSender.isOwner(sock, key, jid).catch(() => false));
    return ownerCache.get(jid);
  }
  function rememberMember(sock, key, jid) {
    if (!contacts) return;
    void Promise.resolve().then(async () => {
      if (await ownerChat(sock, key, jid)) return;
      await contacts.touch(jid);
    }).catch(() => {});
  }

  // Members who have written to the bot in the last 60 days and are still allowed,
  // one chat per person, admins excluded.
  async function broadcastRecipients(sock) {
    const people = new Map();
    for (const { jid } of await contacts.list()) {
      const key = { remoteJid: jid };
      if (isAllowedSender && (!(await isAllowedSender(sock, key, jid)) || await ownerChat(sock, key, jid))) continue;
      const who = isAllowedSender ? await isAllowedSender.resolve(sock, key, jid) : {};
      const person = who.phone || who.lid || jid;
      if (!people.has(person)) people.set(person, jid);
    }
    return [...people.values()].slice(0, 300);
  }

  let broadcastDraft;
  let broadcasting;
  async function broadcastReply(sock, key, jid, body, poll) {
    const p = branding.prefix;
    if (!isAllowedSender) return 'Pengumuman perlukan BOT_ALLOWED_NUMBERS supaya hanya admin boleh menghantarnya.';
    if (!(await isAllowedSender.isOwner(sock, key, jid))) return 'Arahan ini untuk admin sahaja.';
    if (!contacts) return 'Pengumuman perlukan Redis (BAILEYS_AUTH_REDIS_URL, BAILEYS_AUTH_REDIS_TOKEN, BAILEYS_AUTH_ENCRYPTION_KEY).';
    const word = body.trim().toLowerCase();
    if (!body.trim()) {
      return (broadcasting ? `📢 Sedang menghantar: ${broadcasting.sent + broadcasting.failed}/${broadcasting.total}.\n\n` : '')
        + `Cara guna:\n${p}broadcast <mesej> untuk pratonton\n${p}broadcast ya untuk hantar\n${p}broadcast batal untuk batalkan`;
    }
    if (word === 'batal') {
      if (broadcasting) { broadcasting.cancelled = true; return '🛑 Pengumuman dihentikan.'; }
      if (broadcastDraft) { broadcastDraft = undefined; return '🗑️ Draf pengumuman dibuang.'; }
      return 'Tiada pengumuman untuk dibatalkan.';
    }
    if (word === 'ya') {
      if (broadcasting) return `📢 Pengumuman sedang dihantar (${broadcasting.sent + broadcasting.failed}/${broadcasting.total}).`;
      if (!broadcastDraft || Date.now() - broadcastDraft.at > 10 * 60_000) return `Tiada draf. Taip ${p}broadcast <mesej> dahulu.`;
      if (deliveryGuard?.blocked) return '⚠️ WhatsApp sedang menghadkan akaun bot. Pengumuman tidak dihantar.';
      const { content } = broadcastDraft;
      broadcastDraft = undefined;
      const recipients = await broadcastRecipients(sock);
      if (!recipients.length) return 'Tiada ahli untuk dihantar.';
      const run = broadcasting = { total: recipients.length, sent: 0, failed: 0, cancelled: false };
      log.info?.({ stage: 'broadcast', outcome: 'started', recipients: run.total }, 'Broadcast');
      void (async () => {
        // Let the confirmation reach the admin first.
        await new Promise(resolve => setTimeout(resolve, broadcastDelay()));
        for (const target of recipients) {
          if (run.cancelled || stopping || deliveryGuard?.blocked) break;
          try { await sock.sendMessage(target, content); run.sent++; } catch { run.failed++; }
          if (run.sent + run.failed < run.total) await new Promise(resolve => setTimeout(resolve, broadcastDelay()));
        }
        broadcasting = undefined;
        log.info?.({ stage: 'broadcast', outcome: run.cancelled ? 'cancelled' : 'finished', sent: run.sent, failed: run.failed }, 'Broadcast');
        if (!stopping) await sendText(sock, jid, `${run.cancelled ? '🛑 Pengumuman dihentikan' : '✅ Pengumuman selesai'}: ${run.sent} dihantar`
          + (run.failed ? `, ${run.failed} gagal` : '') + (run.sent + run.failed < run.total ? `, ${run.total - run.sent - run.failed} tidak dihantar` : '') + '.');
      })();
      const minutes = Math.max(1, Math.round(recipients.length * 6 / 60));
      return `📢 Menghantar kepada ${recipients.length} ahli, satu demi satu (lebih kurang ${minutes} minit). Anda akan dimaklumkan bila siap.`;
    }
    if (poll) {
      // The same poll goes to every member; WhatsApp limits the question to 255 characters.
      const question = body.trim();
      if (!question) return `Tulis soalan selepas ${p}broadcast dalam Poll.`;
      if (poll.values.length < 2 || poll.values.length > 12) return 'Poll perlu 2 hingga 12 pilihan.';
      const name = `📢 ${question}`.length <= 255 ? `📢 ${question}` : question.slice(0, 255);
      const selectableCount = Math.min(poll.selectableCount, poll.values.length);
      broadcastDraft = { content: { poll: { name, values: poll.values, selectableCount } }, at: Date.now() };
      const count = (await broadcastRecipients(sock)).length;
      return `👀 Pratonton Poll (${count} ahli akan terima):\n\n${name}\n${poll.values.map(value => `◯ ${value}`).join('\n')}\n`
        + `(${selectableCount === 1 ? 'pilih satu' : 'boleh pilih lebih dari satu'})\n\n━━━━━━━━━━\n`
        + `Taip ${p}broadcast ya untuk hantar, atau ${p}broadcast batal.\nUndian akan muncul dalam chat setiap ahli di phone bot.`;
    }
    if (body.trim().length > 2000) return 'Mesej terlalu panjang (maksimum 2000 aksara).';
    const text = `📢 Pengumuman ${branding.name} HD Bot\n\n${body.trim()}`;
    broadcastDraft = { content: { text }, at: Date.now() };
    const count = (await broadcastRecipients(sock)).length;
    return `👀 Pratonton (${count} ahli akan terima):\n\n${text}\n\n━━━━━━━━━━\nTaip ${p}broadcast ya untuk hantar, atau ${p}broadcast batal.`;
  }

  function pump() {
    while (!stopping && active.size < workers && queue.length) {
      const job = queue.shift();
      const controller = new AbortController();
      const task = processMedia(job, controller).catch(() => {
        log.error({ stage: 'processing', reason: 'unexpected_failure' }, 'Media processing failed');
      }).finally(async () => {
        // A shutdown leaves the job in the journal for the next process to resume.
        if (job.journalId && controller.signal.reason !== 'shutdown') {
          await journal.remove(job.journalId).catch(() => {});
        }
        active.delete(controller);
        accepted.delete(job.key);
        job.done();
        pump();
      });
      active.set(controller, task);
    }
    announcePositions();
  }

  async function processMedia({ sock, jid, msg, media, kind, progress, observation }, controller) {
    const started = Date.now();
    const timing = fields => log.info?.(fields, 'Media stage timing');
    let dir;
    let bytes = 0;
    let stage = 'validation';
    let downloadTimer;
    let downloadTimedOut = false;
    let downloadAgent;
    const { signal } = controller;
    const pauseProgress = () => {
      progress?.pause();
      if (downloadAgent) void downloadAgent.destroy().catch(() => {});
    };
    signal.addEventListener('abort', pauseProgress, { once: true });
    const jobTimer = setTimeout(() => controller.abort('job_deadline'), jobTimeoutMs);
    const rejectSize = () => new VideoError('validation', 'input_limit', 'Input exceeds the size limit.', { limitBytes: maxBytes });
    try {
      if (deliveryGuard?.blocked) throw new VideoError('upload', 'reachout_restricted', 'Delivery is suspended.');
      if (mediaMemoryPressure(readMemory())) throw new VideoError('validation', 'memory_pressure', 'Media admission paused due to memory pressure.');
      observation?.update({ stage: 'downloading' });
      const declaredBytes = Number(media.fileLength);
      if (declaredBytes > maxBytes) {
        throw new VideoError('validation', 'input_limit', 'Input exceeds the size limit.', {
          limitBytes: maxBytes, ...(Number.isSafeInteger(declaredBytes) && { declaredBytes })
        });
      }
      stage = 'storage';
      dir = await mkdtemp(path.join(tempRoot, 'wa-baileys-'));
      const input = path.join(dir, 'input');
      const label = kind === 'image' ? 'Gambar' : kind === 'video' ? 'Video' : 'Fail';
      if (!progress) await sendText(sock, jid, `⏳ ${label} diterima, sedang diproses…`);
      progress?.update('downloading');
      let downloadBucket = 0;

      stage = 'download';
      downloadTimer = setTimeout(() => {
        downloadTimedOut = true;
        controller.abort('download_deadline');
      }, downloadTimeoutMs);
      await timeStage('download', timing, async () => {
        // Baileys v7 forwards its dispatcher to fetch but drops options.signal.
        downloadAgent = new DownloadAgent({ connections: 1 });
        signal.throwIfAborted();
        const mediaStream = await downloadMediaMessage(msg, 'stream', { options: { signal, dispatcher: downloadAgent } }, {
          logger: privateLogger, reuploadRequest: sock.updateMediaMessage
        });
        await pipeline(mediaStream, async function* limit(source) {
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > maxBytes) throw rejectSize();
            if (progress && declaredBytes > 0 && Number.isFinite(declaredBytes)) {
              const percent = Math.min(99, Math.floor(bytes / declaredBytes * 100));
              const bucket = Math.floor(percent / 5);
              if (bucket > downloadBucket) {
                downloadBucket = bucket;
                progress.update('downloading', percent);
              }
            }
            yield chunk;
          }
        }, createWriteStream(input, { mode: 0o600 }), { signal });
      });

      clearTimeout(downloadTimer);
      await downloadAgent.close();
      downloadAgent = undefined;
      const imageFormat = kind === 'video' ? null : await detectImageFormat(input);
      const image = kind === 'image' || Boolean(imageFormat);
      stage = image ? 'image' : 'ffmpeg';
      observation?.update({ kind: image ? 'image' : 'video', inputBytes: bytes, ...(image && { stage }) });
      let estimate;
      let output = path.join(dir, 'output.mp4');
      let mimetype = 'video/mp4';
      let metrics;
      let sentInParts = false;
      if (image) {
        const result = await timeStage('image', timing, () => processImage(input, dir, imageFormat, signal));
        ({ path: output, mimetype, metrics } = result);
      } else {
        let preserveHdr = false;
        let hdrAuto = false;
        let hdrChosen = true;
        if (accounts?.getHdr) {
          try {
            const address = await accountAddress(sock, msg.key, jid);
            if (accounts.getHdrChoice) {
              const { mode, chosen } = await accounts.getHdrChoice(address);
              hdrAuto = mode === 'auto';
              hdrChosen = chosen;
              preserveHdr = hdrAuto ? 'auto' : mode === 'on';
            } else if (accounts.getHdrMode) {
              const mode = await accounts.getHdrMode(address);
              hdrAuto = mode === 'auto';
              preserveHdr = hdrAuto ? 'auto' : mode === 'on';
            } else {
              preserveHdr = await accounts.getHdr(address);
            }
          } catch { throw new VideoError('validation', 'hdr_preference_unavailable', 'Could not read HDR preference.'); }
        }
        const hdrNotice = result => {
          // On the default (never chosen) auto mode an SDR video needs no notice.
          if (!hdrAuto || (!hdrChosen && !result.hdrSource)) return;
          const text = result.hdrPreserved ? '✅ HDR dikekalkan tanpa penukaran.'
            : result.hdrSource ? 'ℹ️ HDR tidak dapat dikekalkan untuk video ini. Ia diproses sebagai HD biasa dan mungkin menjadi SDR.'
              : 'ℹ️ Video ini SDR (bukan HDR). Diproses sebagai HD biasa.';
          void sendText(sock, jid, text);
        };
        let hdrNoticeSent = false;
        let downscaleNoticeSent = false;
        const repack = (source, target) => repackVideo(source, target, {
          preserveHdr,
          statusVideo: true, signal, onStage: timing, inputBytes: bytes, readMemory, maxOutputBytes,
          onSizePlan: fields => log.info?.(fields, 'HEVC output size budget'),
          onVideoStage: update => {
            if (update.stage === 'hdr_fallback') {
              log.info?.(update, 'HDR copy not possible, using the standard path');
              return;
            }
            if (update.stage === 'downscale') {
              log.info?.(update, 'High-resolution video downscaled to fit memory');
              if (!downscaleNoticeSent) {
                downscaleNoticeSent = true;
                void sendText(sock, jid, `ℹ️ Video ${update.from.width}×${update.from.height} perlu ditukar dan memori pelayan tak cukup untuk resolusi penuh, jadi ia diproses pada ${update.to.width}×${update.to.height}.`
                  + (hdrAuto ? ' Video 4K HDR iPhone biasanya kekal 4K; video ini tidak dapat disalin terus.' : ' Untuk kekalkan 4K, taip .hdr auto dan hantar semula video.'));
              }
              return;
            }
            if (update.stage === 'attempt') {
              if (update.copyDecision) log.info?.({ videoMode: update.videoMode, attempt: update.attempt, ...update.copyDecision }, 'Video copy decision');
              if (update.hdrSource && !hdrAuto && !hdrNoticeSent) {
                hdrNoticeSent = true;
                void sendText(sock, jid, 'ℹ️ Mod HDR anda: off. Video HDR ini diproses sebagai HD biasa (SDR). Taip .hdr auto untuk kekalkan HDR dan 4K.');
              }
              progress?.startAttempt(update);
              if (observation) {
                const { videoMode, durationSeconds, attempt, width, height, fps } = update;
                estimate = videoMode === 'encode' ? createEncodingProgress(durationSeconds) : undefined;
                const [frames, seconds = 1] = String(fps).split('/').map(Number);
                observation.update({ stage: estimate ? 'processing' : 'copy', method: videoMode,
                  attempt, width, height, fps: frames / seconds, percent: null, etaSeconds: null });
              }
            } else {
              progress?.update(update.stage);
              observation?.update({ stage: update.stage, percent: null, etaSeconds: null });
            }
          },
          onProgress: fields => {
            const measured = estimate?.(fields);
            if (measured) observation.update(measured);
            progress?.sample(fields, measured);
            log.info?.(fields, 'FFmpeg progress');
          }
        });
        const parts = await splitVideo(input, dir, { segmentSeconds: splitSegmentSeconds, signal });
        if (parts.length === 1) {
          metrics = await repack(input, output);
          hdrNotice(metrics);
        } else {
          sentInParts = true;
          await sendText(sock, jid, `✂️ Video panjang dipecah kepada ${parts.length} bahagian. Hantar satu per satu.`);
          for (const [index, part] of parts.entries()) {
            const target = path.join(dir, `out-${index}.mp4`);
            metrics = await repack(part, target);
            if (index === 0) hdrNotice(metrics);
            if (metrics.output.bytes > maxOutputBytes) {
              throw new VideoError('upload', 'output_limit', 'Output exceeds the upload size limit.', {
                outputBytes: metrics.output.bytes, limitBytes: maxOutputBytes
              });
            }
            if (signal.aborted) throw new VideoError('upload', 'timeout', 'Media job timed out.');
            stage = 'upload';
            progress?.update('sending');
            await timeStage('upload', timing, () => sendProcessedMedia(sock, jid, {
              path: target, mimetype, image: false, width: metrics.output.width, height: metrics.output.height
            }, { signal, privateLogger }));
            await rm(target, { force: true }).catch(() => {});
            await rm(part, { force: true }).catch(() => {});
            stage = 'ffmpeg';
          }
        }
      }
      log.info?.({ ...metrics, kind: image ? 'image' : 'video', elapsedMs: Date.now() - started }, 'Media processing completed');
      stage = 'upload';
      if (metrics.output.bytes > maxOutputBytes) {
        throw new VideoError(stage, 'output_limit', 'Output exceeds the upload size limit.', {
          outputBytes: metrics.output.bytes, limitBytes: maxOutputBytes
        });
      }
      if (signal.aborted) throw new VideoError(stage, 'timeout', 'Media job timed out.');
      progress?.update('sending');
      observation?.update({ stage: 'sending', outputBytes: metrics.output.bytes, percent: null, etaSeconds: null });
      if (!sentInParts) {
        await timeStage('upload', timing, () => sendProcessedMedia(sock, jid, {
          path: output, mimetype, image, width: metrics.output.width, height: metrics.output.height
        }, { signal, privateLogger }));
      }
      observation?.finish('success');
      if (!signal.aborted) progress?.finish('completed');
      else progress?.close();
      log.info?.({ stage: 'total', elapsedMs: Date.now() - started, outcome: 'ok' }, 'Media job timing');
      counters.record(true, Date.now() - started);
      try {
        if (accounts) await accounts.record(await accountAddress(sock, msg.key, jid), image ? 'image' : 'video');
      } catch {
        log.error({ stage: 'account', reason: 'statistics_write_failed' }, 'Account update failed');
      }
      try {
        if (usage) await usage.record(await senderEntry(sock, msg.key, jid), image ? 'image' : 'video', bytes);
      } catch {
        log.warn?.({ stage: 'usage', reason: 'write_failed' }, 'Usage update failed');
      }
    } catch (error) {
      const failure = signal.reason === 'shutdown' && !(error instanceof VideoError)
        ? { stage, reason: 'shutdown', stopSource: 'shutdown' }
        : failureDetails(error, stage, downloadTimedOut || signal.aborted);
      observation?.update({ ...(bytes > 0 && { inputBytes: bytes }),
        ...(Number.isSafeInteger(failure.outputBytes) && { outputBytes: failure.outputBytes }) });
      observation?.finish('failed', failure.reason === 'operation_failed' ? stage : failure.reason);
      controller.abort();
      lastFailure = { stage: failure.stage, reason: failure.reason, at: Date.now() };
      log.error({ ...failure, downloadedBytes: bytes, elapsedMs: Date.now() - started }, 'Media processing failed');
      log.info?.({ stage: 'total', elapsedMs: Date.now() - started, outcome: 'failed' }, 'Media job timing');
      if (failure.reason !== 'shutdown') counters.record(false, Date.now() - started, failure.reason);
      if (!stopping) {
        if (progress) progress.finish('failed', replyFor(failure));
        else await sendText(sock, jid, `❌ ${replyFor(failure)}`);
      }
    } finally {
      observation?.discard();
      signal.removeEventListener('abort', pauseProgress);
      clearTimeout(jobTimer);
      clearTimeout(downloadTimer);
      if (downloadAgent) await downloadAgent.destroy().catch(() => {});
      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => log.error({
          stage: 'cleanup', reason: 'cleanup_failed'
        }, 'Video processing failed'));
      }
    }
  }

  async function handleMessages(sock, { messages, type }) {
    if (stopping || deliveryGuard?.blocked || type !== 'notify' || !Array.isArray(messages)) return;
    const jobs = [];
    for (let msg of messages) {
      if (stopping || deliveryGuard?.blocked) break;
      if (!msg) continue;
      const messageKey = msg.key ?? {};
      const jid = jidNormalizedUser(messageKey.remoteJid || '');
      const text = commandText(msg.message);
      const studioCommand = /^\s*\.linkstudio(?:\s|$)/i.test(text);
      const candidate = studioCommand || text.trimStart().startsWith(branding.prefix) || /^\s*(ping|menu|help)(?:\s|$)/i.test(text);
      const trace = candidate ? randomBytes(8).toString('hex') : undefined;
      const address = jid.endsWith('@lid') ? 'lid' : jid.endsWith('@s.whatsapp.net') ? 'pn' : 'other';
      const diagnostic = (stage, fields) => log.info?.({ trace, stage, address, ...fields }, 'WhatsApp command');
      if (trace) diagnostic('received');
      const alias = jidNormalizedUser(messageKey.remoteJidAlt || '');
      const dedupJid = address === 'pn' && /^\d+@lid$/.test(alias) ? alias : jid;
      const retry = address === 'other' ? undefined : retryRequest(msg, text, branding.prefix);
      if (retry) {
        // Hide the admin's ".retry" from the member; it was sent from the bot's own account.
        void Promise.resolve().then(() => sock.sendMessage(jid, { delete: messageKey })).catch(() => {});
        if (retry.invalid) {
          log.warn?.({ stage: 'retry', reason: 'no_quoted_media' }, 'Admin retry ignored');
          const self = sock.user?.id && jidNormalizedUser(sock.user.id);
          if (self) await sendText(sock, self, `↩️ ${branding.prefix}retry perlu dibuat sebagai Reply pada video atau gambar yang dihantar oleh pengguna.`);
          continue;
        }
        log.info?.({ stage: 'retry', address }, 'Admin retry accepted');
        msg = retry;
      }
      // A retry is keyed by the admin's own ".retry" message, so the same video can be retried again.
      const key = messageKey.id && `${dedupJid}:${retry ? 'retry:' : ''}${messageKey.id}`;
      if (messageKey.fromMe && !retry && address !== 'other' && requests) {
        // The owner chatting from the phone marks the chat as personal: no access requests there.
        void Promise.resolve().then(async () => {
          await requests.markPersonal(jid);
          if (alias) await requests.markPersonal(alias);
        }).catch(() => {});
      }
      const skipped = messageKey.fromMe && !retry ? 'own_message' : address === 'other' ? 'unsupported_chat' :
        !msg.message ? 'missing_body' : key && (seen.has(key) || accepted.has(key)) ? 'duplicate' : null;
      if (skipped) {
        if (trace) diagnostic('filtered', { reason: skipped });
        continue;
      }
      if (!retry && isAllowedSender && !(await isAllowedSender(sock, messageKey, jid))) {
        // Strangers get at most the one access-request exchange; otherwise stay silent,
        // because replying to strangers is what gets accounts flagged.
        const who = await isAllowedSender.resolve(sock, messageKey, jid);
        const deniedEntry = who.phone || (who.lid && `lid:${who.lid}`);
        lastDenied = { entry: deniedEntry, at: Date.now(), jid };
        if (key) {
          seen.add(key);
          if (seen.size > 2048) seen.delete(seen.values().next().value);
        }
        await accessRequest(sock, jid, deniedEntry, text, alias || undefined);
        if (trace) {
          // The LID is printed only on request, to copy into BOT_ALLOWED_NUMBERS as lid:<digits>.
          diagnostic('filtered', { reason: 'not_allowed', resolved: Boolean(who.phone),
            ...(process.env.BOT_ALLOWED_LOG_LID === '1' && who.lid && { lid: who.lid }) });
        }
        continue;
      }
      if (key) {
        seen.add(key);
        if (seen.size > 2048) seen.delete(seen.values().next().value);
      }
      if (!retry) rememberMember(sock, messageKey, jid);
      const content = msg.message.ephemeralMessage?.message || msg.message;
      const payload = content.documentWithCaptionMessage?.message || content;
      const document = payload.documentMessage;
      const media = payload.videoMessage || payload.imageMessage || document;
      if (!media) {
        if (!trace) continue;
        diagnostic('handler_invoked');
        let reply;
        try {
          if (studioCommand) {
            reply = studioLink
              ? await studioLink(jid, text.trim().split(/\s+/).slice(1))
              : 'Pautan WhatsApp ke Web Studio tidak tersedia buat masa ini. Anda masih boleh muat turun video di Web Studio.';
          } else {
            const [action] = text.trim().toLowerCase().split(/\s/, 1);
            const memberCommand = [branding.prefix + 'allow', branding.prefix + 'remove', branding.prefix + 'members', branding.prefix + 'pending'].includes(action);
            if (memberCommand) {
              reply = await memberReply(sock, messageKey, jid, action.slice(branding.prefix.length), text.trim().split(/\s+/).slice(1).join(' '));
            } else if (action === branding.prefix + 'users') {
              reply = isAllowedSender && !(await isAllowedSender.isOwner(sock, messageKey, jid)) ? 'Arahan ini untuk admin sahaja.' : await usersReply();
            } else if (action === branding.prefix + 'stats') {
              reply = isAllowedSender && !(await isAllowedSender.isOwner(sock, messageKey, jid)) ? 'Arahan ini untuk admin sahaja.' : await statsReply();
            } else if (action === branding.prefix + 'broadcast') {
              reply = await broadcastReply(sock, messageKey, jid, text.trim().slice(action.length), pollOf(msg.message));
            } else {
            const accountJid = [branding.prefix + 'status', branding.prefix + 'daftar', branding.prefix + 'hdr'].includes(action)
              ? await accountAddress(sock, messageKey, jid) : jid;
            reply = await commandReply(text, accountJid, accounts);
            }
          }
        } catch {
          log.error({ stage: 'account', reason: 'account_command_failed' }, 'Account command failed');
          diagnostic('handler_failed');
          reply = unavailable;
        }
        if (!reply) {
          diagnostic('no_reply', { reason: 'unrecognized_command' });
          continue;
        }
        diagnostic('reply_prepared');
        const receipt = commandReceipts.track(sock, (stage, statusCode) => diagnostic(stage, { statusCode }));
        diagnostic('sending', { route: address, trackingReceipt: Boolean(receipt) });
        try {
          const send = () => sock.sendMessage(jid, { text: reply }, receipt ? { messageId: receipt.messageId } : undefined);
          await (tokenDiagnostics ? tokenDiagnostics.run(trace, send) : send());
          diagnostic('send_resolved');
        } catch (error) {
          receipt?.cancel();
          const { statusCode, reason } = failureDetails(error, 'command_reply', false);
          log.warn?.({ trace, stage: 'command_reply', reason: statusCode === 408 ? 'timeout' : reason, statusCode }, 'WhatsApp command reply failed');
        }
        continue;
      }
      const kind = mediaKind(payload);
      if (document && kind === 'document' && document.mimetype && document.mimetype !== 'application/octet-stream') {
        log.error({ stage: 'validation', reason: 'unsupported_document_type' }, 'Media processing failed');
        await sendText(sock, jid, '❌ Format fail tidak disokong. Hantar MP4, MOV, JPEG, PNG atau HEIC.');
        continue;
      }
      const job = await enqueue({ sock, jid, msg, media, kind, key });
      if (job) jobs.push(job);
    }
    await Promise.all(jobs);
  }

  // Called by the connection manager each time WhatsApp opens; resumes once per process.
  handleMessages.onOpen = sock => {
    const timer = setTimeout(() => void resume(sock).catch(() => {
      log.warn?.({ stage: 'resume', outcome: 'failed' }, 'Resuming interrupted media jobs failed');
    }), resumeDelayMs);
    timer.unref?.();
  };
  handleMessages.resume = resume;
  handleMessages.snapshot = () => ({ activeJobs: active.size, queuedJobs: queue.length, workers, queueCapacity, lastFailure });
  handleMessages.stop = async () => {
    stopping = true;
    commandReceipts.stop();
    for (const progress of progressMessages) progress.close();
    for (const job of queue.splice(0)) {
      job.observation?.discard();
      accepted.delete(job.key);
      job.done();
    }
    for (const controller of active.keys()) controller.abort('shutdown');
    await Promise.all(active.values());
  };
  return handleMessages;
}
