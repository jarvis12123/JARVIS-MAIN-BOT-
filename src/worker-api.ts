
import { config } from "./config.js";
import { getGitHubOidcToken } from "./github-oidc.js";

export async function workerApi<T>(
  action: string,
  payload: Record<string, unknown> = {}
): Promise<T> {
  const token = await getGitHubOidcToken();

  const response = await fetch(config.workerApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      action,
      ...payload
    }),
    signal: AbortSignal.timeout(30000)
  });

  const result = await response.json() as {
    success?: boolean;
    data?: T;
    error?: string;
  };

  if (!response.ok || result.success !== true) {
    throw new Error(result.error || `Worker API failed: ${response.status}`);
  }

  return result.data as T;
}
