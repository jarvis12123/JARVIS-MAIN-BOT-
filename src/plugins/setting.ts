import { jidNormalizedUser } from "@whiskeysockets/baileys";
import type { CommandHandler } from "./types.js";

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
━━━━━━━━━━━━━━━━━━━━》

💡 *View Category:* \`Reply with the number to see...\`
       *EX*: 01

> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

const UNAUTHORIZED_TEXT = `⛔ *J.A.R.V.I.S. SECURITY LOCK*
━━━━━━━━━━━━━━━━━━━━━━
> 🗡️ *Target:* \`Settings Panel\`
> 🚫 *Status:* \`Unauthorized\`
> 👑 *Required:* \`Bot Owner Only\`
━━━━━━━━━━━━━━━━━━━━━━
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

export const settingCommand: CommandHandler = async ({ socket, jid, sender }) => {
  const account = socket.user?.id;
  if (!account) throw new Error("Cannot verify Settings owner: bot account is unavailable");

  let authorized = false;
  try {
    authorized = jidNormalizedUser(account) === jidNormalizedUser(sender);
  } catch {
    authorized = false;
  }

  if (!authorized) {
    await socket.sendMessage(jid, { text: UNAUTHORIZED_TEXT });
    return;
  }

  const sent = await socket.sendMessage(jid, { text: SETTINGS_TEXT });
  if (!sent?.key?.id) throw new Error("WhatsApp did not return a Settings message ID");
};
