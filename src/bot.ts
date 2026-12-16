import makeWASocket, {
  DisconnectReason,
  type WASocket
} from "@whiskeysockets/baileys";

import pino from "pino";
import { createAuthState } from "./auth-store.js";

export async function startBot(
  onDisconnect: (loggedOut: boolean) => void
): Promise<{
  socket: WASocket;
  stop: () => Promise<void>;
}> {
  const { state, saveCreds } = await createAuthState();

  const socket = makeWASocket({
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["JARVIS MOVIE CENTER", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  let closed = false;
  let stopping = false;
  let saveFailed = false;

  socket.ev.on("creds.update", async () => {
    if (stopping || saveFailed) return;

    try {
      await saveCreds();
    } catch (error) {
      saveFailed = true;

      console.error("WhatsApp credentials save failed:", error);

      onDisconnect(false);
    }
  });

  socket.ev.on("connection.update", (update) => {
    if (update.connection === "open") {
      console.log("JARVIS WhatsApp connected");
    }

    if (update.connection === "close" && !closed) {
      closed = true;

      const code = (
        update.lastDisconnect?.error as {
          output?: {
            statusCode?: number;
          };
        } | undefined
      )?.output?.statusCode;

      const loggedOut = code === DisconnectReason.loggedOut;

      console.error(
        loggedOut
          ? "WhatsApp session logged out"
          : "WhatsApp connection closed"
      );

      onDisconnect(loggedOut);
    }
  });

  socket.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" || stopping) return;

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;

      // Ignore group messages in this basic command handler.
      if (message.key.remoteJid?.endsWith("@g.us")) continue;

      const jid = message.key.remoteJid;

      if (!jid) continue;

      const body =
        message.message.conversation ??
        message.message.extendedTextMessage?.text ??
        "";

      const command = body.trim().toLowerCase();

      try {
        if (command === "!ping") {
          await socket.sendMessage(jid, {
            text: "J.A.R.V.I.S. is online."
          });
        } else if (command === "!help") {
          await socket.sendMessage(jid, {
            text: [
              "J.A.R.V.I.S. MOVIE CENTER",
              "",
              "!ping - Check bot status",
              "!help - Show commands"
            ].join("\n")
          });
        }
      } catch (error) {
        console.error("Message handler error:", error);
      }
    }
  });

  return {
    socket,

    stop: async (): Promise<void> => {
      if (stopping) return;

      stopping = true;

      try {
        await saveCreds();
      } finally {
        if (!closed) {
          closed = true;
          socket.end(undefined);
        }
      }
    }
  };
}
