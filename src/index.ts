
import { config } from "./config.js";
import { startBot } from "./bot.js";
import { startHeartbeat } from "./heartbeat.js";
import { workerApi } from "./worker-api.js";

async function main(): Promise<void> {
  console.log("Starting JARVIS Main Bot");

  let stopping = false;
  let heartbeatStop: (() => void) | undefined;
  let botStop: (() => Promise<void>) | undefined;
  let runTimer: ReturnType<typeof setTimeout> | undefined;

  let shutdownPromise: Promise<void> | undefined;

  const finished = new Promise<void>((resolve) => {
    const complete = resolve;

    process.once("beforeExit", () => complete());
  });

  const shutdown = (
    reason: string,
    failed = false
  ): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;

    stopping = true;

    shutdownPromise = (async () => {
      console.log(`Graceful shutdown: ${reason}`);

      if (runTimer) {
        clearTimeout(runTimer);
        runTimer = undefined;
      }

      heartbeatStop?.();
      heartbeatStop = undefined;

      try {
        if (botStop) {
          await botStop();
        }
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
    })();

    return shutdownPromise;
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
        loggedOut
          ? "WhatsApp logged out"
          : "WhatsApp disconnected",
        true
      );
    });

    botStop = bot.stop;

    if (stopping) {
      await botStop();
      return;
    }

    heartbeatStop = startHeartbeat(
      (error) => {
        console.error("Heartbeat failure:", error);
        void shutdown("Heartbeat lost", true);
      },
      () => {
        void shutdown("Admin stop requested");
      }
    );

    runTimer = setTimeout(() => {
      void shutdown("Execution window completed");
    }, config.runWindowMinutes * 60 * 1000);

    console.log(
      `Worker active for ${config.runWindowMinutes} minutes`
    );

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (shutdownPromise) {
          clearInterval(check);
          resolve();
        }
      }, 250);
    });

    await shutdownPromise;
  } catch (error) {
    console.error("Main Bot startup failed:", error);
    await shutdown("Startup failure", true);
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exitCode = 1;
});
