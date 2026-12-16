
import { config } from "./config.js";
import { getGitHubOidcToken } from "./github-oidc.js";

type WorkerApiResponse<T> = {
  success?: boolean;
  data?: T;
  error?: string;
};

export type WorkerApiAction =
  | "heartbeat"
  | "release"
  | "session_status"
  | "auth_snapshot"
  | "auth_write"
  | "get_settings";

export async function workerApi<T = unknown>(
  action: WorkerApiAction,
  payload: Record<string, unknown> = {}
): Promise<T> {
  if (!action || typeof action !== "string") {
    throw new Error("Invalid Worker API action");
  }

  const token = await getGitHubOidcToken();

  const response = await fetch(config.workerApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      ...payload,
      action
    }),
    signal: AbortSignal.timeout(30_000)
  });

  let result: WorkerApiResponse<T>;

  try {
    result = await response.json() as WorkerApiResponse<T>;
  } catch {
    throw new Error(
      `Worker API returned invalid JSON (${response.status})`
    );
  }

  if (!response.ok || result.success !== true) {
    throw new Error(
      result.error ||
      `Worker API request failed (${response.status})`
    );
  }

  if (result.data === undefined) {
    throw new Error("Worker API response is missing data");
  }

  return result.data;
}
