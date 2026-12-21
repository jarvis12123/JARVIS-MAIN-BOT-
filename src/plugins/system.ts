import type { CommandHandler } from "./types.js";

const FOOTER = "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>";
const PROCESS_STARTED_AT = Date.now();

function formatDuration(totalSeconds: number): string {
  const seconds = Math.floor(totalSeconds % 60);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600) % 24;
  const days = Math.floor(totalSeconds / 86400);
  return [days ? `${days}d` : "", hours ? `${hours}h` : "", minutes ? `${minutes}m` : "", `${seconds}s`]
    .filter(Boolean).join(" ");
}

export const aliveCommand: CommandHandler = async ({ socket, jid, startedAt }) => {
  const sent = await socket.sendMessage(jid, {
    text: `💚 *J.A.R.V.I.S. is ONLINE*\n\n> Status: Connected\n> Response: ${Math.max(0, Date.now() - startedAt)}ms\n${FOOTER}`
  });
  if (!sent?.key?.id) throw new Error("Alive response was not accepted");
};

export const uptimeCommand: CommandHandler = async ({ socket, jid }) => {
  const sent = await socket.sendMessage(jid, {
    text: `⏱️ *J.A.R.V.I.S. UPTIME*\n\n> Active: ${formatDuration((Date.now() - PROCESS_STARTED_AT) / 1000)}\n${FOOTER}`
  });
  if (!sent?.key?.id) throw new Error("Uptime response was not accepted");
};

export const infoCommand: CommandHandler = async ({ socket, jid }) => {
  const sent = await socket.sendMessage(jid, {
    text: `╭─「 ℹ️ *J.A.R.V.I.S. INFO* 」\n│\n├─ 🤖 Name: J.A.R.V.I.S. MD Bot\n├─ 📡 Status: Online\n├─ ⚙️ Runtime: Node.js\n├─ 📦 Version: 1.0.0\n├─ ◈ Prefix: .\n└─ 🛠️ Developer: NEXORA Dev.\n━━━━━━━━━━━━━━━━━━━━》\n${FOOTER}`
  });
  if (!sent?.key?.id) throw new Error("Info response was not accepted");
};

const HELP: Record<string, string> = {
  ".menu": "`.menu` — Open the main category menu.",
  ".setting": "`.setting` or `.settings` — Open the owner-only Settings panel.",
  ".ping": "`.ping` — Measure command response acceptance time.",
  ".alive": "`.alive` — Check whether the bot is online.",
  ".info": "`.info` — Show bot information.",
  ".uptime": "`.uptime` — Show this process's active runtime.",
  ".owner": "`.owner` — Show the paired WhatsApp owner contact.",
  ".jid": "`.jid` — Owner only; show the current chat and sender JIDs.",
  ".forward": "`.forward <jid>` — Owner only; reply to a message to forward it to one JID.",
  ".forward2": "`.forward2 <jid>,<jid>` — Owner only; reply to a message to forward it to multiple JIDs.",
  ".cinesubz": "`.cinesubz <movie name>` — Search CineSubz review entries."
};

export const helpCommand: CommandHandler = async ({ socket, jid, args }) => {
  const requested = (args[0] ?? "").toLowerCase();
  const text = requested
    ? HELP[requested] ?? `❌ No help is available for \`${requested}\`.`
    : `📖 *J.A.R.V.I.S. HELP*\n\n${Object.values(HELP).join("\n")}\n\n${FOOTER}`;
  const sent = await socket.sendMessage(jid, { text });
  if (!sent?.key?.id) throw new Error("Help response was not accepted");
};
