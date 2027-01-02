export function parseCommand(text = '') {
  const command = text.trim().split(/\s+/, 1)[0].toLowerCase();
  if (['media', '/media'].includes(command)) return 'media';
  if (['help', '/help', 'menu'].includes(command)) return 'help';
  if (['ping', '/ping'].includes(command)) return 'ping';
  if (['status', '/status'].includes(command)) return 'status';
  if (['users', '/users', 'stats', '/stats'].includes(command)) return 'users';
  return null;
}

// Owner-only report of who has used the bot, newest first.
export function usageReport(list = []) {
  if (!list.length) return '📊 Belum ada pengguna lagi.';
  const size = bytes => {
    const mb = bytes / (1024 * 1024);
    return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  };
  const when = time => new Date(time).toLocaleString('en-GB',
    { timeZone: 'Asia/Kuala_Lumpur', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const lines = list.map((u, i) => `${i + 1}. +${u.number} — ${u.count} video · ${size(u.bytes)} · akhir ${when(u.last)}`);
  return ['📊 *Pengguna bot* (terkini dulu)', '', ...lines, '', `Jumlah: ${list.length} nombor`].join('\n');
}

export const HELP_TEXT = [
  '🎬 *WhatsApp HD Repack Bot*',
  '',
  'Send me a video and I will repack it as MP4 (H.264 + AAC, yuv420p), keeping its aspect ratio.',
  '',
  '*Commands*',
  '• MEDIA — hantar video sebagai dokumen (MP4/MOV)',
  '• HELP — show this guide',
  '• PING — check if the bot is responding',
  '• STATUS — show service status',
  '',
  'Send one video per message. Large or unsupported videos may be rejected.'
].join('\n');
