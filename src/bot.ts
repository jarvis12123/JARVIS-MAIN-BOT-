
import makeWASocket, {
  DisconnectReason,
  type WASocket
} from "@whiskeysockets/baileys";

import { pino } from "pino";
import { createAuthState } from "./auth-store.js";
import { workerApi } from "./worker-api.js";

export async function startBot(
  onDisconnect: (loggedOut: boolean) => void
): Promise<{
  socket: WASocket;
  stop: () => Promise<void>;
}> {
  const { state, saveCreds } = await createAuthState();

  await workerApi("session_status", {
    status: "connecting"
  });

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
  let saveQueue = Promise.resolve();

  socket.ev.on("creds.update", () => {
    if (stopping || saveFailed) return;

    saveQueue = saveQueue
      .then(() => saveCreds())
      .catch(async error => {
        saveFailed = true;
        console.error("WhatsApp credentials save failed:", error);

        try {
          await workerApi("session_status", { status: "error" });
        } catch {
          // The worker will also stop if the API is unavailable.
        }

        onDisconnect(false);
      });
  });

  socket.ev.on("connection.update", update => {
    if (update.connection === "open") {
      console.log("JARVIS WhatsApp connected");

      void workerApi("session_status", {
        status: "connected",
        account_jid: socket.user?.id ?? null
      }).catch(error => {
        console.error("Could not update connected status:", error);
        onDisconnect(false);
      });
    }

    if (update.connection === "close" && !closed) {
      closed = true;

      const code = (
        update.lastDisconnect?.error as {
          output?: { statusCode?: number };
        } | undefined
      )?.output?.statusCode;

      const loggedOut = code === DisconnectReason.loggedOut;

      void workerApi("session_status", {
        status: loggedOut ? "logged_out" : "disconnected"
      })
        .catch(error => {
          console.error("Could not update disconnected status:", error);
        })
        .finally(() => {
          if (!stopping) onDisconnect(loggedOut);
        });
    }
  });

  socket.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" || stopping) return;

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;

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
        await saveQueue;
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
