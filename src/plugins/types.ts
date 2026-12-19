import type { WASocket, WAMessage } from "@whiskeysockets/baileys";

export type CommandContext = {
  socket: WASocket;
  message: WAMessage;
  jid: string;
  sender: string;
  args: string[];
  startedAt: number;
};

export type CommandHandler = (
  context: CommandContext
) => Promise<void>;
