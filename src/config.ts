
function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

export const config = {
  supabaseUrl: required("SUPABASE_URL"),
  authorizeUrl: required("AUTHORIZE_URL"),
  workerApiUrl: required("MAIN_WORKER_API_URL"),

  workerId: required("AUTHORIZED_WORKER_ID"),
  runId: required("AUTHORIZED_RUN_ID"),

  runWindowMinutes: Number(
    process.env.RUN_WINDOW_MINUTES || 345
  ),

  githubRepositoryId: required("GITHUB_REPOSITORY_ID"),
  githubRunId: required("GITHUB_RUN_ID"),
  githubRunAttempt: required("GITHUB_RUN_ATTEMPT")
};

if (
  !Number.isInteger(config.runWindowMinutes) ||
  config.runWindowMinutes < 1 ||
  config.runWindowMinutes > 345
) {
  throw new Error("Invalid RUN_WINDOW_MINUTES");
}
