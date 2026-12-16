import { workerApi } from "./worker-api.js";

const HEARTBEAT_INTERVAL_MS = 60_000;

export function startHeartbeat(
  onFailure: (error: Error) => void
): () => void {
  let stopped = false;
  let busy = false;
  let failureReported = false;

  const tick = async (): Promise<void> => {
    if (stopped || busy) return;

    busy = true;

    try {
      await workerApi("heartbeat");
    } catch (error) {
      if (!failureReported) {
        failureReported = true;
        stopped = true;

        onFailure(
          error instanceof Error
            ? error
            : new Error("Heartbeat failed")
        );
      }
    } finally {
      busy = false;
    }
  };

  // First heartbeat immediately.
  void tick();

  const timer = setInterval(() => {
    void tick();
  }, HEARTBEAT_INTERVAL_MS);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
