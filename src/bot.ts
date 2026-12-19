
import makeWASocket, {
  DisconnectReason,
  type WASocket,
  type WAMessage
} from "@whiskeysockets/baileys";

import { pino } from "pino";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createAuthState } from "./auth-store.js";
import { workerApi } from "./worker-api.js";

import type { CommandContext } from "./plugins/types.js";
import { menuCommand } from "./plugins/menu.js";
import { settingCommand } from "./plugins/setting.js";
import { pingCommand } from "./plugins/ping.js";
import {
  cinesubzCommand,
  handleCineSubzReply
} from "./plugins/cinesubz.js";

const STARTUP_IMAGE_PATH = resolve(
  process.cwd(),
  "assets",
  "jarvis-banner.png"
);

const STARTUP_MESSAGE = `✈︎ 𝐉.𝐀.𝐑.𝐕.𝐈.𝐒. 𝐈𝐒 𝐂𝐎𝐍𝐍𝐄𝐂𝐓𝐄𝐃....
━━━━━━━━━━━━━━━━━━━━━━
> 🤖 *Bot:* \`J.A.R.V.I.S. MD Bot\`
> 📡 *Status:* \`Online\`
> 🎛️ *Mode:* \`public\`
> ◈ *Prefix:* \`[ . ]\`
> 🚀 *Start:* \`.menu\`
━━━━━━━━━━━━━━━━━━━━━━
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

async function sendStartupNotification(
  socket: WASocket
): Promise<void> {
  const personalJid = socket.user?.id;

  if (!personalJid) {
    throw new Error("WhatsApp personal JID is unavailable");
  }

  const image = await readFile(STARTUP_IMAGE_PATH);

  await socket.sendMessage(personalJid, {
    image,
    caption: STARTUP_MESSAGE
  });

  console.log("Startup notification sent");
}

function extractMessageBody(message: WAMessage): string {
  const content = message.message;

  if (!content) return "";

  return (
    content.conversation ??
    content.extendedTextMessage?.text ??
    content.imageMessage?.caption ??
    content.videoMessage?.caption ??
    content.documentMessage?.caption ??
    ""
  ).trim();
}

function getSenderJid(message: WAMessage, chatJid: string): string {
  return message.key.participant ?? chatJid;
}

async function dispatchCommand(
  socket: WASocket,
  message: WAMessage,
  jid: string,
  sender: string,
  startedAt: number,
  body: string
): Promise<void> {
  const parts = body.trim().split(/\s+/);
  const commandName = (parts.shift() ?? "").toLowerCase();
  const args = parts;

  const context: CommandContext = {
    socket,
    message,
    jid,
    sender,
    args,
    startedAt
  };

  switch (commandName) {
    case ".menu":
      if (args.length === 0) {
        await menuCommand(context);
      }
      return;

    case ".setting":
    case ".settings":
      if (args.length === 0) {
        await settingCommand(context);
      }
      return;

    case ".ping":
      if (args.length === 0) {
        await pingCommand(context);
      }
      return;

    case ".cinesubz":
      await cinesubzCommand(context);
      return;

    default:
      // Unknown commands are intentionally silent.
      return;
  }
}

export async function startBot(
  onDisconnect: (loggedOut: boolean) => void
): Promise<{
  socket: WASocket;
  stop: () => Promise<void>;
}> {
  const {
    state,
    saveCreds,
    flushAuthWrites
  } = await createAuthState();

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
  let startupNotificationAttempted = false;

  let saveQueue = Promise.resolve();

  const activeHandlers = new Set<Promise<void>>();

  socket.ev.on("creds.update", () => {
    if (stopping || saveFailed) return;

    saveQueue = saveQueue
      .then(() => saveCreds())
      .catch(async error => {
        saveFailed = true;

        console.error("WhatsApp credentials save failed:", error);

        try {
          await workerApi("session_status", {
            status: "error"
          });
        } catch {
          // Shutdown handles the final persistence state.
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

      if (!startupNotificationAttempted) {
        startupNotificationAttempted = true;

        void sendStartupNotification(socket).catch(error => {
          console.error("Startup notification failed:", error);
        });
      }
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
          if (!stopping) {
            onDisconnect(loggedOut);
          }
        });
    }
  });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify" || stopping) return;

    const task = (async (): Promise<void> => {
      for (const message of messages) {
        if (stopping || !message.message || message.key.fromMe) {
          continue;
        }

        const jid = message.key.remoteJid;

        if (!jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast")) {
          continue;
        }

        const sender = getSenderJid(message, jid);
        const body = extractMessageBody(message);

        if (!body) continue;

        const startedAt = Date.now();

        try {
          // Numeric selections are accepted only as replies to
          // the matching CineSubz bot message.
          const handled = await handleCineSubzReply(
            socket,
            message,
            jid,
            sender
          );

          if (handled) continue;

          // Only the explicitly approved dot commands are routed.
          if (!body.startsWith(".")) continue;

          await dispatchCommand(
            socket,
            message,
            jid,
            sender,
            startedAt,
            body
          );
        } catch (error) {
          console.error("Message handler error:", error);
        }
      }
    })();

    activeHandlers.add(task);

    void task.then(
      () => activeHandlers.delete(task),
      error => {
        activeHandlers.delete(task);
        console.error("Message handler failed:", error);
      }
    );
  });

  return {
    socket,

    stop: async (): Promise<void> => {
      if (stopping) return;

      stopping = true;

      await Promise.all([...activeHandlers]);

      if (!closed) {
        closed = true;
        socket.end(undefined);
      }

      await saveQueue;

      if (saveFailed) {
        throw new Error(
          "Credential persistence failed before shutdown"
        );
      }

      await saveCreds();
      await flushAuthWrites();

      console.log("WhatsApp auth state saved successfully");
    }
  };
}
