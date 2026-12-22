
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
  | "get_settings"
  | "cinesubz_search"
  | "cinesubz_info"
  | "cinesubz_download"
  | "create_movie_delivery_task"
  | "claim_movie_delivery_task"
  | "update_movie_delivery_task";

export type CineSubzSearchResponse = {
  success: boolean;
  data?: {
    movies?: Array<{
      title: string;
      url: string;
      type?: string;
      image?: string;
      rating?: string;
      badge?: string;
    }>;
  };
};

export type CineSubzInfoResponse = {
  success: boolean;
  data?: {
    title?: string;
    year?: string | number;
    imdbId?: string;
    imdbRating?: string | number;
    imdbVotes?: string | number;
    rating?: string | number;
    votes?: string | number;
    quality?: string;
    duration?: string;
    country?: string;
    director?: string;
    subtitleBy?: string;
    poster?: string;
    genres?: string[];
    description?: string;
    downloadLinks?: Array<{
      link: string;
      info: string;
    }>;
  };
};

export type CineSubzDownloadResponse = {
  success: boolean;
  data?: {
    success?: boolean;
    name?: string;
    size?: string;
    dl_links?: Array<{
      type: string;
      url: string;
      id?: string;
    }>;
    ms?: number;
  };
};

export type CreatedDeliveryTask = {
  task_id: string;
  worker_id: string;
};

export type ClaimedDeliveryTask = {
  task_id: string;
  recipient_jid: string;
  selected_qualities: string[];
  source_url: string;
  details: Record<string, unknown>;
};

export type DeliveryTaskStatus =
  | "sending"
  | "sent"
  | "failed";

const RESPONSE_BODY_LIMIT = 500;

function safeResponseBody(body: string): string {
  return body
    .replace(
      /Bearer\s+[^\s"'<>]+/gi,
      "Bearer [REDACTED]"
    )
    .replace(
      /("(?:access_token|token|authorization|password|secret|api_key)"\s*:\s*")[^"]*"/gi,
      '$1[REDACTED]"'
    )
    .slice(0, RESPONSE_BODY_LIMIT);
}

export async function workerApi<T = unknown>(
  action: WorkerApiAction,
  payload: Record<string, unknown> = {}
): Promise<T> {
  if (!action || typeof action !== "string") {
    throw new Error("Invalid Worker API action");
  }

  if (!config.workerApiUrl) {
    throw new Error("Worker API URL is not configured");
  }

  const token = await getGitHubOidcToken();

  const timeoutMs = action === "cinesubz_download" ? 120_000 : 30_000;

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
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store"
  });

  const responseText = await response.text();

  let result: WorkerApiResponse<T>;

  try {
    result = JSON.parse(
      responseText
    ) as WorkerApiResponse<T>;
  } catch {
    const body = safeResponseBody(responseText);

    throw new Error(
      `Worker API returned invalid JSON ` +
      `(action=${action}, status=${response.status}, ` +
      `content-type=${response.headers.get("content-type") || "unknown"}): ` +
      `${body || "Empty response"}`
    );
  }

  if (!response.ok || result.success !== true) {
    const errorMessage =
      typeof result.error === "string" && result.error.trim()
        ? result.error.slice(0, RESPONSE_BODY_LIMIT)
        : `Worker API request failed (${response.status})`;

    throw new Error(
      `Worker API error ` +
      `(action=${action}, status=${response.status}): ` +
      errorMessage
    );
  }

  if (result.data === undefined) {
    throw new Error(
      `Worker API response is missing data (action=${action})`
    );
  }

  return result.data;
}

export function cinesubzSearch(
  query: string
): Promise<CineSubzSearchResponse> {
  return workerApi<CineSubzSearchResponse>(
    "cinesubz_search",
    { query }
  );
}

export function cinesubzInfo(
  url: string
): Promise<CineSubzInfoResponse> {
  return workerApi<CineSubzInfoResponse>(
    "cinesubz_info",
    { url }
  );
}

export function cinesubzDownload(
  url: string
): Promise<CineSubzDownloadResponse> {
  return workerApi<CineSubzDownloadResponse>(
    "cinesubz_download",
    { url }
  );
}

export function createMovieDeliveryTask(payload: {
  movie_url: string;
  quality_url: string;
  recipient_jid: string;
  quality: string;
}): Promise<CreatedDeliveryTask> {
  return workerApi<CreatedDeliveryTask>(
    "create_movie_delivery_task",
    payload
  );
}

export function claimMovieDeliveryTask(
  taskId: string
): Promise<ClaimedDeliveryTask> {
  return workerApi<ClaimedDeliveryTask>(
    "claim_movie_delivery_task",
    { task_id: taskId }
  );
}

export function updateMovieDeliveryTask(
  taskId: string,
  status: DeliveryTaskStatus,
  error?: string
): Promise<{ task_id: string; status: string }> {
  return workerApi(
    "update_movie_delivery_task",
    {
      task_id: taskId,
      status,
      error
    }
  );
}
