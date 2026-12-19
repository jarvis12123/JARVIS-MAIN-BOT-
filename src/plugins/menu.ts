import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CommandHandler } from "./types.js";

const BANNER_PATH = resolve(
  process.cwd(),
  "assets",
  "jarvis-menu-banner.png"
);

const MENU_TEXT = `╭─「 🤖 𝗝.𝗔.𝗥.𝗩.𝗜.𝗦. 𝗠𝗘𝗡𝗨 」
│
├─ 🎬 .cinesubz <name>
├─ ⚙️ .setting
├─ ⚙️ .settings
├─ 📡 .ping
├─ 📖 .menu
│
╰───────────────────────────●●►

> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

export const menuCommand: CommandHandler = async ({
  socket,
  jid
}) => {
  const image = await readFile(BANNER_PATH);

  await socket.sendMessage(jid, {
    image,
    caption: MENU_TEXT
  });
};
