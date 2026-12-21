
import type { CommandHandler } from "./types.js";

export const pingCommand: CommandHandler = async ({
  socket,
  jid,
  startedAt
}) => {
  // Processing time measured immediately before sending the response.
  const elapsed = Math.max(0, Date.now() - startedAt);

  const sent = await socket.sendMessage(jid, {
    text: `🏓 *PONG*\n\n> Processing time: ${elapsed}ms`
  });

  if (!sent?.key?.id) {
    throw new Error("Ping response was not accepted by WhatsApp");
  }
};
