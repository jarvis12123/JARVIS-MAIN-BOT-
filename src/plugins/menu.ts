
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type {
  WASocket,
  WAMessage
} from "@whiskeysockets/baileys";

import type { CommandHandler } from "./types.js";

const BANNER_PATH = resolve(
  process.cwd(),
  "assets",
  "jarvis-menu-banner.png"
);

const MENU_STATE_TTL = 15 * 60 * 1000;

type MenuState = {
  messageId: string;
  createdAt: number;
};

const menuStates = new Map<string, MenuState>();

const MENU_TEXT = `⚡ *J.A.R.V.I.S. MD BOT — MENU*
━━━━━━━━━━━━━━━━━━━━━━
> 🤖 *Bot:* \`J.A.R.V.I.S. MD\`
> ◈ *Prefix:* \`[ . ]\`
> 🎛️ *Mode:* \`public\`

├─[01] *Movies & Subtitles*🎬
│
├─[02] *AI & Voice*🤖
│
├─[03] *Media & Downloaders*📥
│
├─[04] *Group Tools*👥
│
├─[05] *System & Owner*📡
│
━━━━━━━━━━━━━━━━━━━━

> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

const SUBMENUS: Record<string, string> = {
  "01": `╭─「 *Movies & Subtitles Menu 🎬* 」
│
├─ \`.cinesubz <name>\`
├─ \`.cinesubztv <name>\`
├─ \`.dl <link>\`
│
━━━━━━━━━━━━━━━━━━━━》
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "02": `╭─「  *AI & Voice Menu 🤖* 」
│
├─ \`.jarvis <text>\`
├─ \`.sinhala <text>\`
│
━━━━━━━━━━━━━━━━━━━━》
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "03": `╭─「 *Media & Downloaders 📥*」
│
├─ \`.yt <url>\`
├─ \`.ig <url>\`
├─ \`.tt <url>\`
├─ \`.fb <url>\`
│
━━━━━━━━━━━━━━━━━━━━》
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "04": `╭─「 *Group Tools* 👥 」
│
├─ \`.tagall\`
├─ \`.hidetag <msg>\`
├─ \`.kick @user\`
├─ \`.demote @user\`
├─ \`.antilink\`
│
━━━━━━━━━━━━━━━━━━━━》
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`,

  "05": `╭─「 *System & Owner*📡 」
│
├─ \`.alive\`
├─ \`.settings\`
├─ \`.ping\`
├─ \`.owner\`
├─ \`.restart\`
│
━━━━━━━━━━━━━━━━━━━━》

> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`
};

function getMenuStateKey(
  jid: string,
  sender: string
): string {
  return `${jid}:${sender}`;
}

function cleanExpiredMenuStates(): void {
  const now = Date.now();

  for (const [key, state] of menuStates) {
    if (now - state.createdAt > MENU_STATE_TTL) {
      menuStates.delete(key);
    }
  }
}

function extractReplyText(message: WAMessage): string {
  const content = message.message;

  if (!content) {
    return "";
  }

  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    ""
  ).trim();
}

async function sendMenuImage(
  socket: WASocket,
  jid: string,
  caption: string
): Promise<string> {
  const image = await readFile(BANNER_PATH);

  const sent = await socket.sendMessage(jid, {
    image,
    caption
  });

  const messageId = sent?.key?.id;

  if (!messageId) {
    throw new Error("Menu image message ID is unavailable");
  }

  return messageId;
}

export const menuCommand: CommandHandler = async ({
  socket,
  jid,
  sender
}) => {
  cleanExpiredMenuStates();

  const messageId = await sendMenuImage(
    socket,
    jid,
    MENU_TEXT
  );

  menuStates.set(
    getMenuStateKey(jid, sender),
    {
      messageId,
      createdAt: Date.now()
    }
  );

  console.log("Main menu registered:", messageId);
};

export async function handleMenuReply(
  socket: WASocket,
  message: WAMessage,
  jid: string,
  sender: string
): Promise<boolean> {
  if (message.key.fromMe || !message.message) {
    return false;
  }

  cleanExpiredMenuStates();

  const quotedMessageId =
    message.message.extendedTextMessage
      ?.contextInfo?.stanzaId;

  if (!quotedMessageId) {
    return false;
  }

  const stateKey = getMenuStateKey(jid, sender);
  const state = menuStates.get(stateKey);

  if (!state || state.messageId !== quotedMessageId) {
    return false;
  }

  const reply = extractReplyText(message);

  if (!/^(0?[1-5])$/.test(reply)) {
    return false;
  }

  const selectedNumber = reply.padStart(2, "0");
  const submenu = SUBMENUS[selectedNumber];

  if (!submenu) {
    return false;
  }

  // Send the same banner with the selected submenu.
  const submenuMessageId = await sendMenuImage(
    socket,
    jid,
    submenu
  );

  console.log(
    `Menu ${selectedNumber} sent: ${submenuMessageId} for ${sender}`
  );

  return true;
}
