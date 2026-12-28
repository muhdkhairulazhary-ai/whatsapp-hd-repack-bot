export const branding = {
  name: process.env.BOT_NAME?.trim() || 'Shelby+',
  fullName: process.env.BOT_FULL_NAME?.trim() || 'Shelby+ HD Status Bot',
  tagline: process.env.BOT_TAGLINE?.trim() || 'Your Status. Your Quality.',
  prefix: process.env.BOT_PREFIX?.trim() || '.'
};

if (!/^[^\p{L}\p{N}\s]{1,4}$/u.test(branding.prefix)) throw new Error('Invalid BOT_PREFIX');

const registrationDate = new Intl.DateTimeFormat('ms-MY', {
  dateStyle: 'long', timeZone: 'Asia/Kuala_Lumpur'
});

function cleanName(value) {
  if (value.length > 256) return null;
  const name = value.normalize('NFKC').replace(/\p{Zs}+/gu, ' ').trim();
  if ([...name].length > 50 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .’'\-]*$/u.test(name)) return null;
  return name;
}

export async function commandReply(text, jid, accounts, brand = branding) {
  const { name, fullName, tagline, prefix } = brand;
  const title = section => `*${name.toUpperCase()} | ${section}*`;
  const registerHint = `Daftar dengan ${prefix}daftar Nama.`;
  const commands = [
    `${prefix}daftar Nama — Daftar akaun`, `${prefix}status — Semak akaun`,
    `${prefix}menu — Menu utama`, `${prefix}help — Bantuan`, `${prefix}hdr on/off/auto — Tetapan HDR (Beta)`
  ].join('\n');
  const value = text.trim();
  const [command, argument = ''] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(value)?.slice(1) || [];
  const action = command?.startsWith(prefix) ? command.slice(prefix.length).toLowerCase() : command?.toLowerCase();
  if (action === 'hdr' && command.startsWith(prefix)) {
    const option = argument.trim().toLowerCase();
    if (option && !['on', 'off', 'auto'].includes(option)) return `Gunakan ${prefix}hdr on, ${prefix}hdr off atau ${prefix}hdr auto.`;
    if (option === 'auto' && !accounts.setHdrMode) return `Gunakan ${prefix}hdr on atau ${prefix}hdr off.`;
    if (option) await (option === 'auto' ? accounts.setHdrMode(jid, 'auto') : accounts.setHdr(jid, option === 'on'));
    const mode = option || (accounts.getHdrMode ? await accounts.getHdrMode(jid) : (await accounts.getHdr(jid)) ? 'on' : 'off');
    if (mode === 'auto') {
      return 'HDR Auto aktif. Video HDR yang serasi kekal HDR tanpa penukaran, selainnya diproses sebagai HD biasa. Bot akan beritahu apa yang berlaku. WhatsApp Status mungkin menukar HDR kepada SDR.';
    }
    return mode === 'on'
      ? 'HDR Preserve (Beta) aktif. Hanya HDR yang boleh disalin tanpa penukaran diterima. WhatsApp Status mungkin menukar HDR kepada SDR.'
      : 'HDR Preserve dimatikan. Mod HD biasa digunakan dan video HDR mungkin kehilangan HDR.';
  }
  if (action === 'ping') return '🏓 Pong!';
  const howTo = `📌 *CARA GUNA (3 langkah)*\n1️⃣ Tekan ➕ › *Document* › *Choose Photo or Video*\n`
    + '2️⃣ Pilih video dan tekan *Send*\n3️⃣ Tunggu bot hantar balik, kemudian *forward ke Status*';
  const gallery = '⚠️ Jangan hantar dari Gallery/Photos. WhatsApp akan kecilkan kualiti video sebelum sampai ke bot.';
  const supports = '✅ Video MP4/MOV sehingga 4K 120fps, maksimum 150MB dan 60 saat\n✅ Gambar JPEG, PNG, HEIC juga boleh';
  if (action === 'menu') return [
    `🎬 *${name.toUpperCase()} HD BOT*\nStatus WhatsApp jelas, tak kabur.`,
    howTo, gallery, supports,
    `⚙️ *ARAHAN*\n${prefix}hdr auto — Untuk video HDR iPhone (disyorkan)\n${prefix}status — Semak akaun anda\n${prefix}help — Bantuan`,
    tagline
  ].join('\n\n');
  if (action === 'help') return [
    `❓ *${name.toUpperCase()} | BANTUAN*`,
    howTo, gallery, supports,
    `🔁 *KENAPA HDR AUTO?*\nVideo iPhone selalunya HDR. Dengan ${prefix}hdr auto, video HDR disalin terus tanpa ditukar (laju dan kekal 4K), video biasa diproses seperti biasa.`,
    `ℹ️ Media dipulangkan tanpa kapsyen. WhatsApp mungkin memampatkan sedikit apabila disiarkan ke Status.`,
    `⚙️ *SEMUA ARAHAN*\n${commands}`,
    tagline
  ].join('\n\n');
  if (action === 'daftar' && command.startsWith(prefix)) {
    const displayName = cleanName(argument);
    if (!displayName) {
      const existing = await accounts.get(jid);
      if (existing.registeredAt) return `${title('PENDAFTARAN')}\n\nAkaun anda sudah aktif.\nNama: ${existing.name}\nSemak akaun dengan ${prefix}status.`;
      return `Nama tidak sah. Gunakan 1–50 aksara, termasuk huruf, nombor, ruang, noktah, apostrof atau sempang. ${registerHint}`;
    }
    const { account, changed } = await accounts.register(jid, displayName);
    return [
      title('PENDAFTARAN'), changed ? '✅ Pendaftaran berjaya!' : 'Akaun anda sudah aktif.',
      `Nama: ${account.name}\nStatus: Aktif\nPelan: Unlimited Free\nKredit: Tidak diperlukan`,
      changed ? `Selamat datang ke ${name}.` : `Semak akaun dengan ${prefix}status.`
    ].join('\n\n');
  }
  if (action === 'status' && command.startsWith(prefix)) {
    const account = await accounts.get(jid);
    if (!account.registeredAt) return `${title('MY ACCOUNT')}\n\nAnda belum berdaftar. ${registerHint}`;
    return [
      title('MY ACCOUNT'),
      `👤 Nama: ${account.name}\n✅ Status: Aktif\n💎 Pelan: Unlimited Free\n🎬 Video diproses: ${account.videos}\n🖼️ Gambar diproses: ${account.images}\n📅 Tarikh daftar: ${registrationDate.format(new Date(account.registeredAt))}`,
      tagline
    ].join('\n\n');
  }
}
