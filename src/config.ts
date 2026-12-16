function required(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }

  return value;
}

const runWindowMinutes = Number(
  process.env.RUN_WINDOW_MINUTES ?? "345"
);

if (
  !Number.isInteger(runWindowMinutes) ||
  runWindowMinutes < 1 ||
  runWindowMinutes > 345
) {
  throw new Error("RUN_WINDOW_MINUTES must be between 1 and 345");
}

export const config = {
  supabaseUrl: required("SUPABASE_URL"),
  authorizeUrl: required("AUTHORIZE_URL"),
  workerApiUrl: required("MAIN_WORKER_API_URL"),

  workerId: required("AUTHORIZED_WORKER_ID"),
  runId: required("AUTHORIZED_RUN_ID"),

  runWindowMinutes,

  githubRepositoryId: required("GITHUB_REPOSITORY_ID"),
  githubRunId: required("GITHUB_RUN_ID"),
  githubRunAttempt: required("GITHUB_RUN_ATTEMPT")
};
