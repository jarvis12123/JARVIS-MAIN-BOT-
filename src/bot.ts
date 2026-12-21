
import makeWASocket, {
  DisconnectReason,
  jidNormalizedUser,
  type WASocket,
  type WAMessage
} from "@whiskeysockets/baileys";

import { pino } from "pino";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createAuthState } from "./auth-store.js";
import { workerApi } from "./worker-api.js";

import type { CommandContext } from "./plugins/types.js";

import {
  menuCommand,
  handleMenuReply
} from "./plugins/menu.js";

import { settingCommand } from "./plugins/setting.js";
import { pingCommand } from "./plugins/ping.js";

import {
  aliveCommand,
  helpCommand,
  infoCommand,
  uptimeCommand
} from "./plugins/system.js";

import {
  forward2Command,
  forwardCommand,
  jidCommand,
  ownerCommand
} from "./plugins/owner.js";

import {
  cinesubzCommand,
  handleCineSubzReply,
  waitForCineSubzDeliveries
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
  const rawJid = socket.user?.id;

  if (!rawJid) {
    throw new Error("WhatsApp personal JID is unavailable");
  }

  const personalJid = jidNormalizedUser(rawJid);

  if (!personalJid) {
    throw new Error("Could not normalize WhatsApp personal JID");
  }

  console.log("Startup notification target:", personalJid);

  try {
    const image = await readFile(STARTUP_IMAGE_PATH);

    const sent = await socket.sendMessage(personalJid, {
      image,
      caption: STARTUP_MESSAGE
    });

    if (!sent?.key?.id) {
      throw new Error("WhatsApp did not return an image message ID");
    }

    console.log(
      "Startup image notification accepted:",
      sent.key.id
    );

    return;
  } catch (imageError) {
    console.error(
      "Startup image notification failed; trying text fallback:",
      imageError
    );
  }

  const sent = await socket.sendMessage(personalJid, {
    text: STARTUP_MESSAGE
  });

  if (!sent?.key?.id) {
    throw new Error("WhatsApp did not return a text message ID");
  }

  console.log(
    "Startup text notification accepted:",
    sent.key.id
  );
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

function getSenderJid(
  message: WAMessage,
  chatJid: string
): string {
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

    case ".alive":
      if (args.length === 0) {
        await aliveCommand(context);
      }
      return;

    case ".help":
      await helpCommand(context);
      return;

    case ".info":
      if (args.length === 0) {
        await infoCommand(context);
      }
      return;

    case ".uptime":
      if (args.length === 0) {
        await uptimeCommand(context);
      }
      return;

    case ".jid":
      if (args.length === 0) {
        await jidCommand(context);
      }
      return;

    case ".owner":
      if (args.length === 0) {
        await ownerCommand(context);
      }
      return;

    case ".forward":
      await forwardCommand(context);
      return;

    case ".forward2":
      await forward2Command(context);
      return;

    case ".cinesubz":
      await cinesubzCommand(context);
      return;

    default:
      // Unknown commands remain intentionally silent.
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

  let saveQueue: Promise<void> = Promise.resolve();

  const activeHandlers = new Set<Promise<void>>();

  socket.ev.on("creds.update", () => {
    if (stopping || saveFailed) return;

    saveQueue = saveQueue
      .then(() => saveCreds())
      .catch(async error => {
        saveFailed = true;

        console.error(
          "WhatsApp credentials save failed:",
          error
        );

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

      const accountJid = socket.user?.id
        ? jidNormalizedUser(socket.user.id)
        : null;

      void workerApi("session_status", {
        status: "connected",
        account_jid: accountJid
      }).catch(error => {
        console.error(
          "Could not update connected status:",
          error
        );

        onDisconnect(false);
      });

      if (!startupNotificationAttempted && !stopping) {
        startupNotificationAttempted = true;

        void sendStartupNotification(socket).catch(error => {
          console.error(
            "Startup notification failed completely:",
            error
          );
        });
      }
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

      void workerApi("session_status", {
        status: loggedOut
          ? "logged_out"
          : "disconnected"
      })
        .catch(error => {
          console.error(
            "Could not update disconnected status:",
            error
          );
        })
        .finally(() => {
          if (!stopping) {
            onDisconnect(loggedOut);
          }
        });
    }
  });

  const activeSenders = new Set<string>();
  const lastCommandAt = new Map<string, number>();
  const duplicateCommands = new Map<string, number>();

  let activeCommandCount = 0;

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify" || stopping) return;

    for (const message of messages) {
      const task = (async (): Promise<void> => {
        if (stopping || !message.message) return;

        const jid = message.key.remoteJid;

        if (
          !jid ||
          jid.endsWith("@broadcast") ||
          jid === "status@broadcast"
        ) {
          return;
        }

        const accountJid = socket.user?.id
          ? jidNormalizedUser(socket.user.id)
          : undefined;

        const isSelfChat = Boolean(
          accountJid &&
          jid.endsWith("@s.whatsapp.net") &&
          jidNormalizedUser(jid) === accountJid
        );

        // Ignore messages sent by the bot in all chats
        // except the owner's personal self-chat.
        if (message.key.fromMe && !isSelfChat) return;

        const sender = message.key.fromMe && isSelfChat
          ? accountJid!
          : getSenderJid(message, jid);

        const body = extractMessageBody(message);

        if (!body) return;

        const startedAt = Date.now();
        const senderKey = JSON.stringify([jid, sender]);

        if (body.startsWith(".")) {
          // No queue: ignore if this sender already has
          // an active command or global capacity is full.
          if (
            activeSenders.has(senderKey) ||
            activeCommandCount >= 3
          ) {
            return;
          }

          const now = Date.now();

          const lastAt = lastCommandAt.get(senderKey) ?? 0;

          if (now - lastAt < 2000) return;

          const fingerprint =
            `${senderKey}:${body.trim().toLowerCase()}`;

          const duplicateAt =
            duplicateCommands.get(fingerprint) ?? 0;

          if (now - duplicateAt < 3000) return;

          lastCommandAt.set(senderKey, now);
          duplicateCommands.set(fingerprint, now);

          activeSenders.add(senderKey);
          activeCommandCount++;

          // Periodic map cleanup.
          for (const [key, timestamp] of duplicateCommands) {
            if (now - timestamp > 30_000) {
              duplicateCommands.delete(key);
            }
          }

          for (const [key, timestamp] of lastCommandAt) {
            if (now - timestamp > 60_000) {
              lastCommandAt.delete(key);
            }
          }

          try {
            // Reaction must never block command execution.
            void socket.sendMessage(jid, {
              react: {
                text: "🚀",
                key: message.key
              }
            }).catch(error => {
              console.warn(
                "Command receipt reaction failed:",
                error
              );
            });

            await dispatchCommand(
              socket,
              message,
              jid,
              sender,
              startedAt,
              body
            );
          } finally {
            // Reaction removal must never delay the command.
            void socket.sendMessage(jid, {
              react: {
                text: "",
                key: message.key
              }
            }).catch(error => {
              console.warn(
                "Command receipt reaction removal failed:",
                error
              );
            });

            activeSenders.delete(senderKey);

            activeCommandCount = Math.max(
              0,
              activeCommandCount - 1
            );
          }

          return;
        }

        const menuHandled = await handleMenuReply(
          socket,
          message,
          jid,
          sender
        );

        if (menuHandled) return;

        await handleCineSubzReply(
          socket,
          message,
          jid,
          sender
        );
      })();

      activeHandlers.add(task);

      void task.then(
        () => activeHandlers.delete(task),
        error => {
          activeHandlers.delete(task);

          console.error(
            "Message handler failed:",
            error
          );
        }
      );
    }
  });

  return {
    socket,

    stop: async (): Promise<void> => {
      if (stopping) return;

      stopping = true;

      await Promise.all([...activeHandlers]);

      await waitForCineSubzDeliveries();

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

      console.log(
        "WhatsApp auth state saved successfully"
      );
    }
  };
}
