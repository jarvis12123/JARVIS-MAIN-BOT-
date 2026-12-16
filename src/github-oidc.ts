
export async function getGitHubOidcToken(): Promise<string> {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

  if (!requestUrl || !requestToken) {
    throw new Error("GitHub OIDC environment is unavailable");
  }

  const url = new URL(requestUrl);
  url.searchParams.set("audience", "jarvis-main-bot");

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${requestToken}`
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error("GitHub OIDC token request failed");
  }

  const result = await response.json() as {
    value?: string;
  };

  if (!result.value) {
    throw new Error("GitHub OIDC token was empty");
  }

  return result.value;
}
