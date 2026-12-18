
import makeWASocket, {
  DisconnectReason,
  type WASocket
} from "@whiskeysockets/baileys";

import { pino } from "pino";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createAuthState } from "./auth-store.js";
import { workerApi } from "./worker-api.js";

const STARTUP_IMAGE_PATH = resolve(
  process.cwd(),
  "assets",
  "jarvis-banner.png"
);

const STARTUP_MESSAGE = `✈︎ 𝐉.𝐀.𝐑.𝐕.𝐒. 𝐈𝐒 𝐂𝐎𝐍𝐍𝐄𝐂𝐓𝐄𝐃....
━━━━━━━━━━━━━━━━━━━━━━
> 🤖 *Bot:* \`J.A.R.V.I.S. MD Bot\`
> 📞 *Number:* \`+94XXXXXXXXX\`
> 📡 *Status:* \`Online\`
> 🎛️ *Mode:* \`public\`
> ◈ *Prefix:* \`[ . ]\`
> ⏱️ *Uptime:* \`0s\`
> 💾 *RAM:* \`0 MB\`
> ⚡ *Speed:* \`0 ms\`
> 🚀 *Start:* \`.menu\` 
━━━━━━━━━━━━━━━━━━━━━━
> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>`;

async function sendStartupNotification(
  socket: WASocket
): Promise<void> {
  const personalJid = socket.user?.id;

  if (!personalJid) {
    throw new Error(
      "WhatsApp personal JID is unavailable"
    );
  }

  const image = await readFile(
    STARTUP_IMAGE_PATH
  );

  await socket.sendMessage(personalJid, {
    image,
    caption: STARTUP_MESSAGE
  });

  console.log(
    "Startup notification sent to personal WhatsApp chat"
  );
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
    logger: pino({
      level: "silent"
    }),
    printQRInTerminal: false,
    browser: [
      "JARVIS MOVIE CENTER",
      "Chrome",
      "1.0.0"
    ],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  let closed = false;
  let stopping = false;
  let saveFailed = false;

  // Prevent duplicate startup notifications
  // during reconnect events in the same process.
  let startupNotificationAttempted = false;

  let saveQueue = Promise.resolve();

  const activeHandlers = new Set<
    Promise<void>
  >();

  // --------------------------------------------------
  // CREDENTIALS UPDATE
  // --------------------------------------------------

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
          // Shutdown will handle persistence failure.
        }

        onDisconnect(false);
      });
  });

  // --------------------------------------------------
  // CONNECTION UPDATE
  // --------------------------------------------------

  socket.ev.on(
    "connection.update",
    update => {
      if (update.connection === "open") {
        console.log(
          "JARVIS WhatsApp connected"
        );

        void workerApi("session_status", {
          status: "connected",
          account_jid: socket.user?.id ?? null
        }).catch(error => {
          console.error(
            "Could not update connected status:",
            error
          );

          onDisconnect(false);
        });

        // Send one image notification per process startup.
        if (!startupNotificationAttempted) {
          startupNotificationAttempted = true;

          void sendStartupNotification(socket)
            .catch(error => {
              console.error(
                "Startup notification failed:",
                error
              );
            });
        }
      }

      if (
        update.connection === "close" &&
        !closed
      ) {
        closed = true;

        const code = (
          update.lastDisconnect?.error as {
            output?: {
              statusCode?: number
            };
          } | undefined
        )?.output?.statusCode;

        const loggedOut =
          code === DisconnectReason.loggedOut;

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
    }
  );

  // --------------------------------------------------
  // MESSAGE HANDLER
  // --------------------------------------------------

  socket.ev.on(
    "messages.upsert",
    ({ messages, type }) => {
      if (
        type !== "notify" ||
        stopping
      ) {
        return;
      }

      const task = (async (): Promise<void> => {
        for (const message of messages) {
          if (stopping) break;

          if (
            !message.message ||
            message.key.fromMe
          ) {
            continue;
          }

          // Process private messages only.
          if (
            message.key.remoteJid?.endsWith(
              "@g.us"
            )
          ) {
            continue;
          }

          const jid = message.key.remoteJid;

          if (!jid) continue;

          const body =
            message.message.conversation ??
            message.message.extendedTextMessage?.text ??
            "";

          const command = body
            .trim()
            .toLowerCase();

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
            console.error(
              "Message handler error:",
              error
            );
          }
        }
      })();

      activeHandlers.add(task);

      void task.then(
        () => {
          activeHandlers.delete(task);
        },
        error => {
          activeHandlers.delete(task);

          console.error(
            "Message handler failed:",
            error
          );
        }
      );
    }
  );

  // --------------------------------------------------
  // GRACEFUL STOP
  // --------------------------------------------------

  return {
    socket,

    stop: async (): Promise<void> => {
      if (stopping) return;

      stopping = true;

      // Wait for already-running message handlers.
      await Promise.all([
        ...activeHandlers
      ]);

      // Close the WhatsApp socket.
      if (!closed) {
        closed = true;
        socket.end(undefined);
      }

      // Wait for queued credential writes.
      await saveQueue;

      if (saveFailed) {
        throw new Error(
          "Credential persistence failed before shutdown"
        );
      }

      // Save latest credentials.
      await saveCreds();

      // Wait for all queued authentication writes.
      await flushAuthWrites();

      console.log(
        "WhatsApp auth state saved successfully"
      );
    }
  };
}
