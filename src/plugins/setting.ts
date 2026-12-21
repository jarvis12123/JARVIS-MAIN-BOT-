
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  jidNormalizedUser
} from "@whiskeysockets/baileys";

import type { CommandHandler } from "./types.js";

const BANNER_PATH = resolve(
  process.cwd(),
  "assets",
  "jarvis-settings-banner.png"
);

const SETTINGS_TEXT = `╭─「 ⚙️ 𝗝.𝗔.𝗥.𝗩.𝗜.𝗦. 𝗦𝗘𝗧𝗧𝗜𝗡𝗚𝗦 」
│
├─ 01. 💬 Chat & Message.
├─ 02. 👥 Group Management.
├─ 03. 🎬 Movie Search.
├─ 04. 🎨 Bot Appearance.
├─ 05. 🛡️ Security & Permissions.
├─ 06. 🤖 Automation.
├─ 07. 📊 Owner Dashboard.
│
╰───────────────────────────●●►

💡 *View Category:* Reply with the number to see the category.

> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

const UNAUTHORIZED_TEXT = `⛔ *J.A.R.V.I.S. SECURITY LOCK*
━━━━━━━━━━━━━━━━━━━━━━
> 🗡️ *Target:* \`Settings Panel\`
> 🚫 *Status:* \`Unauthorized\`
> 👑 *Required:* \`Bot Owner Only\`
━━━━━━━━━━━━━━━━━━━━━━
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

export const settingCommand: CommandHandler = async ({
  socket,
  jid,
  sender
}) => {
  const botAccount = socket.user?.id;

  if (!botAccount) {
    throw new Error(
      "Cannot verify Settings owner: bot account is unavailable"
    );
  }

  const ownerJid = jidNormalizedUser(botAccount);
  const senderJid = jidNormalizedUser(sender);

  // Only the paired WhatsApp account can access Settings.
  if (
    !ownerJid ||
    !senderJid ||
    ownerJid !== senderJid
  ) {
    await socket.sendMessage(jid, {
      text: UNAUTHORIZED_TEXT
    });

    return;
  }

  const image = await readFile(BANNER_PATH);

  const sent = await socket.sendMessage(jid, {
    image,
    caption: SETTINGS_TEXT
  });

  if (!sent?.key?.id) {
    throw new Error(
      "WhatsApp did not return a Settings message ID"
    );
  }
};
