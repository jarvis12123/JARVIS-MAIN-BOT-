import type { CommandHandler } from "./types.js";

export const pingCommand: CommandHandler = async ({
  socket,
  jid,
  message,
  startedAt
}) => {
  // First send establishes the WhatsApp acceptance point.
  const initial = await socket.sendMessage(jid, {
    text: "📡 *J.A.R.V.I.S. PING*\nMeasuring response time..."
  }, { quoted: message });

  if (!initial?.key?.id) {
    throw new Error("Ping request was not accepted by WhatsApp");
  }

  const elapsed = Math.max(0, Date.now() - startedAt);

  // Edit the accepted message so the displayed value includes the
  // initial WhatsApp send acceptance time.
  const edited = await socket.sendMessage(jid, {
    text: `🏓 *PONG*\n\n> Response acceptance: ${elapsed}ms`,
    edit: initial.key
  });

  if (!edited?.key?.id) {
    throw new Error("Ping result edit was not accepted by WhatsApp");
  }
};
