
let cachedToken: string | null = null;
let cachedExpiry = 0;
let tokenRequest: Promise<string> | null = null;

const REFRESH_MARGIN_MS = 60_000;

function getTokenExpiry(token: string): number {
  const parts = token.split(".");
  const payloadPart = parts[1];

  if (parts.length !== 3 || !payloadPart) {
    throw new Error("Invalid GitHub OIDC token format");
  }

  try {
    const normalizedPayload = payloadPart
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(
        Math.ceil(payloadPart.length / 4) * 4,
        "="
      );

    const payload = JSON.parse(
      atob(normalizedPayload)
    ) as { exp?: number };

    if (
      typeof payload.exp !== "number" ||
      !Number.isFinite(payload.exp)
    ) {
      throw new Error("Missing token expiry");
    }

    return payload.exp * 1000;
  } catch {
    throw new Error(
      "Could not read GitHub OIDC token expiry"
    );
  }
}

async function requestNewToken(): Promise<string> {
  const requestUrl =
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL;

  const requestToken =
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

  if (!requestUrl || !requestToken) {
    throw new Error(
      "GitHub OIDC environment is unavailable"
    );
  }

  const url = new URL(requestUrl);
  url.searchParams.set("audience", "jarvis-main-bot");

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${requestToken}`
    },
    signal: AbortSignal.timeout(15_000),
    cache: "no-store"
  });

  if (!response.ok) {
    throw new Error(
      "GitHub OIDC token request failed"
    );
  }

  const result = await response.json() as {
    value?: string;
  };

  if (!result.value) {
    throw new Error("GitHub OIDC token was empty");
  }

  const expiry = getTokenExpiry(result.value);

  if (expiry <= Date.now() + REFRESH_MARGIN_MS) {
    throw new Error(
      "GitHub OIDC token expires too soon"
    );
  }

  cachedToken = result.value;
  cachedExpiry = expiry;

  return result.value;
}

export async function getGitHubOidcToken(): Promise<string> {
  if (
    cachedToken &&
    cachedExpiry > Date.now() + REFRESH_MARGIN_MS
  ) {
    return cachedToken;
  }

  if (tokenRequest) {
    return tokenRequest;
  }

  tokenRequest = requestNewToken();

  try {
    return await tokenRequest;
  } finally {
    tokenRequest = null;
  }
}
