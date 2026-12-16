
import { workerApi } from "./worker-api.js";

export function startHeartbeat(
  onFailure: (error: Error) => void
): () => void {
  let stopped = false;
  let busy = false;

  const timer = setInterval(async () => {
    if (stopped || busy) return;

    busy = true;

    try {
      await workerApi("heartbeat");
    } catch (error) {
      stopped = true;
      onFailure(
        error instanceof Error ? error : new Error("Heartbeat failed")
      );
    } finally {
      busy = false;
    }
  }, 60_000);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
