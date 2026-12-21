
import type {
  WASocket,
  WAMessage
} from "@whiskeysockets/baileys";

import { jidNormalizedUser } from "@whiskeysockets/baileys";
import type { CommandHandler } from "./types.js";

const MENU_STATE_TTL = 15 * 60 * 1000;

type MenuState = {
  messageId: string;
  createdAt: number;
};

const menuStates = new Map<string, MenuState>();

const MENU_TEXT = `╭─「 🤖 *J.A.R.V.I.S. MD — MENU* 」
│
├─[01] 👑 *Owner Only Menu.*
├─[02] 🎬 *Movie Search.*
├─[03]📥 *Downloaders.*
├─[04] 🧠 *AI & Tools.*
└─[05] ⚡ *System & Info.*
━━━━━━━━━━━━━━━━━━━━》

💡 *Reply with a category number to open*
Ex: 01

> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

const OWNER_DENIED = `⛔ *J.A.R.V.I.S. SECURITY LOCK*
━━━━━━━━━━━━━━━━━━━━━━
> 🗡️ *Menu ID:* \`01\`
> 🚫 *Status:* \`ACCESS DENIED\`
> 👑 *Authorized:* \`Bot Owner\`
━━━━━━━━━━━━━━━━━━━━━━
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

const SUBMENUS: Record<string, string> = {
  "01": `╭─「 👑 *OWNER ONLY MENU* 」
│
├─ 🆔 \`.jid\` · Get chat/user JID
├─ ↪️ \`.forward <jid>\` · Forward quoted message
├─ 🔀 \`.forward2 <jid>,<jid>,<jid>\` · Multi-forward
├─ 👁️ \`.vv\` · View-once unlock / resend
├─ 📸 \`.ss\` · Save / screenshot status
├─ 📢 \`.bc <text>\` · Broadcast to chats
├─ 🌐 \`.gbc <text>\` · Broadcast to groups
├─ 🔌 \`.join <link>\` · Join group via invite
├─ 🚪 \`.leave\` · Leave current group
├─ 📵 \`.block <num/reply>\` · Block user
├─ ✅ \`.unblock <num/reply>\` · Unblock user
├─ ♻️ \`.restart\` · Restart bot process
└─ 💾 \`.backup\` · Backup session / DB
━━━━━━━━━━━━━━━━━━━━》

💡 *Owner commands only · Prefix:* \`[ . ]\`
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "02": `╭─「 🎬 *MOVIE SEARCH* 」
│
├─ 🔎 \`.cinesubz <name>\` · Get Movie Files
├─ 📺 \`.cinesubztv <name>\` · Get series Files
├─ ⭐ \`.imdb <title>\` · IMDb rating & info
├─ 🎞️ \`.tmdb <title>\` · TMDB metadata
├─ 🎭 \`.cast <movie>\` · Cast & crew list
├─ 🔥 \`.trending\` · Trending movies/shows
├─ 🆕 \`.latest\` · Latest releases
└─ 💬 \`.sub <movie>\` · Subtitle search
━━━━━━━━━━━━━━━━━━━━》

💡 *Reply with a number to select result*
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "03": `╭─「 📥 *DOWNLOADERS* 」
│
├─ ▶️ \`.yt <url/query>\` · YouTube video
├─ 🎵 \`.mp3 <url/query>\` · YouTube audio
├─ 🎬 \`.fb <url>\` · Facebook video
├─ 📸 \`.ig <url>\` · Instagram reel/post
├─ 🎶 \`.tt <url>\` · TikTok no-watermark
├─ 📌 \`.pin <url>\` · Pinterest media
├─ 🐦 \`.tw <url>\` · X / Twitter media
└─ 📦 \`.apk <name>\` · App / APK search
━━━━━━━━━━━━━━━━━━━━》

💡 *Paste a valid link or search query*
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "04": `╭─「 🧠 *AI & TOOLS* 」
│
├─ 🤖 \`.ai <prompt>\` · Chat with AI
├─ 🎨 \`.img <prompt>\` · Generate AI image
├─ 🌐 \`.tr <lang> <text>\` · Translate text
├─ 📝 \`.ocr\` · Image to text (reply)
├─ 🔊 \`.tts <text>\` · Text to speech
├─ ✂️ \`.sticker\` · Image/video to sticker
├─ 🧾 \`.qr <text>\` · Generate QR code
└─ 🔗 \`.short <url>\` · Shorten link
━━━━━━━━━━━━━━━━━━━━》

💡 *Reply to media for tools like .ocr / .sticker*
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "05": `╭─「 ⚡ *SYSTEM & INFO* 」
│
├─ 🏓 \`.ping\` · Latency & response time
├─ 💚 \`.alive\` · Bot online status
├─ 📜 \`.menu\` · Main command menu
├─ 📖 \`.help <cmd>\` · Command usage guide
├─ ℹ️ \`.info\` · Bot information
├─ ⏱️ \`.uptime\` · Active runtime
└─ 👑 \`.owner\` · Owner contact card
━━━━━━━━━━━━━━━━━━━━》

💡 *Public info commands · Prefix:* \`[ . ]\`
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`
};

function getKey(jid: string, sender: string): string {
  return JSON.stringify([jid, sender]);
}

function cleanExpired(): void {
  const now = Date.now();

  for (const [key, state] of menuStates) {
    if (now - state.createdAt > MENU_STATE_TTL) {
      menuStates.delete(key);
    }
  }
}

function getReplyText(message: WAMessage): string {
  const content = message.message;

  if (!content) return "";

  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    ""
  ).trim();
}

function isOwner(socket: WASocket, sender: string): boolean {
  const account = socket.user?.id;

  if (!account) return false;

  try {
    return jidNormalizedUser(account) === jidNormalizedUser(sender);
  } catch {
    return false;
  }
}

export const menuCommand: CommandHandler = async ({
  socket,
  jid,
  sender
}) => {
  cleanExpired();

  const sent = await socket.sendMessage(jid, {
    text: MENU_TEXT
  });

  if (!sent?.key?.id) {
    throw new Error("Main menu message ID is unavailable");
  }

  menuStates.set(getKey(jid, sender), {
    messageId: sent.key.id,
    createdAt: Date.now()
  });
};

export async function handleMenuReply(
  socket: WASocket,
  message: WAMessage,
  jid: string,
  sender: string
): Promise<boolean> {
  if (!message.message) return false;

  cleanExpired();

  const quotedId =
    message.message.extendedTextMessage
      ?.contextInfo?.stanzaId ??
    message.message.imageMessage
      ?.contextInfo?.stanzaId ??
    message.message.videoMessage
      ?.contextInfo?.stanzaId;

  if (!quotedId) return false;

  const state = menuStates.get(getKey(jid, sender));

  if (!state || state.messageId !== quotedId) {
    return false;
  }

  const reply = getReplyText(message);

  if (!/^(0?[1-5])$/.test(reply)) {
    return false;
  }

  const selected = reply.padStart(2, "0");

  if (selected === "01" && !isOwner(socket, sender)) {
    await socket.sendMessage(jid, {
      text: OWNER_DENIED
    });

    return true;
  }

  const submenu = SUBMENUS[selected];

  if (!submenu) return false;

  const sent = await socket.sendMessage(jid, {
    text: submenu
  });

  if (!sent?.key?.id) {
    throw new Error("Submenu message ID is unavailable");
  }

  // Submenu replies cannot open another category.
  menuStates.delete(getKey(jid, sender));

  return true;
}
