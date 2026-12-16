
import { workerApi } from "./worker-api.js";

const HEARTBEAT_INTERVAL_MS = 60_000;

type HeartbeatResult = {
  renewed: boolean;
  stop_requested: boolean;
};

export function startHeartbeat(
  onFailure: (error: Error) => void,
  onStopRequested: () => void
): () => void {
  let stopped = false;
  let busy = false;
  let failureReported = false;

  const tick = async (): Promise<void> => {
    if (stopped || busy) return;

    busy = true;

    try {
      const result = await workerApi<HeartbeatResult>("heartbeat");

      if (result.renewed !== true) {
        throw new Error("Worker lease was not renewed");
      }

      if (result.stop_requested === true) {
        stopped = true;
        onStopRequested();
      }
    } catch (error) {
      if (!failureReported && !stopped) {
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

  void tick();

  const timer = setInterval(() => {
    void tick();
  }, HEARTBEAT_INTERVAL_MS);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
