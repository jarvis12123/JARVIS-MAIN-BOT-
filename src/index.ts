
import { config } from "./config.js";
import { startBot } from "./bot.js";
import { startHeartbeat } from "./heartbeat.js";
import { workerApi } from "./worker-api.js";

type BotHandle = Awaited<ReturnType<typeof startBot>>;

async function main(): Promise<void> {
  console.log("Starting JARVIS Main Bot");

  let stopping = false;
  let botStop: (() => Promise<void>) | undefined;
  let startupPromise: Promise<BotHandle> | undefined;
  let heartbeatStop: (() => void) | undefined;
  let runTimer: ReturnType<typeof setTimeout> | undefined;
  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (
    reason: string,
    initiallyFailed = false
  ): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;

    stopping = true;

    shutdownPromise = (async () => {
      let failed = initiallyFailed;

      console.log(`Graceful shutdown: ${reason}`);

      if (runTimer) {
        clearTimeout(runTimer);
        runTimer = undefined;
      }

      heartbeatStop?.();
      heartbeatStop = undefined;

      // Wait until startup finishes before releasing the lease.
      if (startupPromise && !botStop) {
        try {
          const bot = await startupPromise;
          botStop = bot.stop;
        } catch (error) {
          console.error("Bot startup did not complete:", error);
          failed = true;
        }
      }

      // Save session state and stop the WhatsApp socket.
      try {
        if (botStop) {
          await botStop();
        }
      } catch (error) {
        console.error("Bot shutdown error:", error);
        failed = true;
      }

      // Release the lease only after shutdown has completed.
      try {
        await workerApi("release", {
          final_status: failed ? "error" : "idle"
        });
        console.log("Main Worker lease released");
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
    startupPromise = startBot((loggedOut) => {
      void shutdown(
        loggedOut
          ? "WhatsApp logged out"
          : "WhatsApp disconnected",
        true
      );
    });

    const bot = await startupPromise;
    botStop = bot.stop;

    // A stop request may have arrived during startup.
    if (stopping) {
      await shutdownPromise;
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
