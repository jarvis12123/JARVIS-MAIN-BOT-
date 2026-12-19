import type { CommandHandler } from "./types.js";

export const pingCommand: CommandHandler = async ({
  socket,
  jid,
  startedAt
}) => {
  const ping = Math.max(0, Date.now() - startedAt);

  await socket.sendMessage(jid, {
    text: `📌️PING:${ping}ms`
  });
};
