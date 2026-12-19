import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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

export const settingCommand: CommandHandler = async ({
  socket,
  jid
}) => {
  const image = await readFile(BANNER_PATH);

  await socket.sendMessage(jid, {
    image,
    caption: SETTINGS_TEXT
  });
};
