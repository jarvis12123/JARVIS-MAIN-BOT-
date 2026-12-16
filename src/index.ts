
import { config } from "./config.js";
import { startBot } from "./bot.js";
import { startHeartbeat } from "./heartbeat.js";
import { workerApi } from "./worker-api.js";

async function main() {
  console.log("Starting JARVIS Main Bot");

  let stopping = false;
  let heartbeatStop: (() => void) | undefined;
  let botStop: (() => Promise<void>) | undefined;

  const shutdown = async (reason: string, failed = false) => {
    if (stopping) return;
    stopping = true;

    console.log(`Graceful shutdown: ${reason}`);

    if (heartbeatStop) heartbeatStop();

    try {
      if (botStop) await botStop();
    } catch (error) {
      console.error("Bot shutdown error:", error);
      failed = true;
    }

    try {
      await workerApi("release", {
        final_status: failed ? "error" : "idle"
      });
    } catch (error) {
      console.error("Worker lease release failed:", error);
      failed = true;
    }

    process.exitCode = failed ? 1 : 0;
  };

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  try {
    const bot = await startBot((loggedOut) => {
      void shutdown(
        loggedOut ? "WhatsApp logged out" : "WhatsApp disconnected",
        true
      );
    });

    botStop = bot.stop;

    heartbeatStop = startHeartbeat((error) => {
      console.error("Heartbeat failure:", error);
      void shutdown("Heartbeat lost", true);
    });

    const runTimer = setTimeout(() => {
      void shutdown("Execution window completed");
    }, config.runWindowMinutes * 60 * 1000);

    const originalShutdown = shutdown;

    // Keep the process alive until shutdown.
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (stopping) {
          clearInterval(check);
          clearTimeout(runTimer);
          resolve();
        }
      }, 1000);
    });

    clearTimeout(runTimer);
    await originalShutdown("Worker stopped");
  } catch (error) {
    console.error("Main Bot failed:", error);

    await shutdown("Startup failure", true);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exitCode = 1;
});
