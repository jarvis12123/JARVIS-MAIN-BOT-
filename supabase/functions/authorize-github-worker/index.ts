
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "jarvis-main-bot";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

const jwks = createRemoteJWKSet(
  new URL("https://token.actions.githubusercontent.com/.well-known/jwks")
);

function reply(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders,
  });
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.length) {
    throw new Error(`Invalid GitHub claim: ${name}`);
  }
  return value;
}

function safeInteger(value: unknown, name: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new Error(`Invalid GitHub claim: ${name}`);
  }
  return result;
}

function getAdminClient() {
  const url = Deno.env.get("SUPABASE_URL");
  let key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");

  if (secretKeysRaw) {
    const parsed = JSON.parse(secretKeysRaw);
    if (typeof parsed.default === "string") {
      key = parsed.default;
    }
  }

  if (!url || !key) {
    throw new Error("Supabase server configuration unavailable");
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return reply({
      authorized: false,
      error: "Method not allowed",
    }, 405);
  }

  try {
    // 1. Verify GitHub Actions OIDC token.
    const authorization = req.headers.get("authorization") ?? "";
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];

    if (!token) {
      return reply({
        authorized: false,
        error: "Missing GitHub OIDC token",
      }, 401);
    }

    const { payload } = await jwtVerify(token, jwks, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
      clockTolerance: 5,
    });

    // 2. Read trusted GitHub identity claims.
    const repositoryId = safeInteger(
      payload.repository_id,
      "repository_id"
    );

    const ownerId = safeInteger(
      payload.repository_owner_id,
      "repository_owner_id"
    );

    const runId = safeInteger(payload.run_id, "run_id");
    const runAttempt = safeInteger(
      payload.run_attempt,
      "run_attempt"
    );

    const repository = requiredString(
      payload.repository,
      "repository"
    );

    const repositoryOwner = requiredString(
      payload.repository_owner,
      "repository_owner"
    );

    const ref = requiredString(payload.ref, "ref");
    const workflowRef = requiredString(
      payload.workflow_ref,
      "workflow_ref"
    );

    const eventName = requiredString(
      payload.event_name,
      "event_name"
    );

    const sha = requiredString(payload.sha, "sha");
    const workflow = requiredString(
      payload.workflow,
      "workflow"
    );

    if (!/^[a-f0-9]{40}$/i.test(sha)) {
      throw new Error("Invalid GitHub commit SHA");
    }

    if (!["workflow_dispatch", "schedule"].includes(eventName)) {
      return reply({
        authorized: false,
        error: "Workflow event is not permitted",
      }, 403);
    }

    // 3. Create trusted server-side Supabase client.
    const db = getAdminClient();

    // 4. Resolve repository -> bot instance.
    // UID is derived from the verified DB mapping.
    // Never trust a UID supplied by the workflow.
    const { data: repo, error: repoError } = await db
      .from("jarvis_bot_github_repositories")
      .select(`
        id,
        bot_id,
        owner_user_id,
        github_repository_id,
        github_owner_id,
        owner,
        repository_name,
        full_name,
        default_branch,
        workflow_path,
        verification_status
      `)
      .eq("github_repository_id", repositoryId)
      .eq("github_owner_id", ownerId)
      .eq("full_name", repository)
      .eq("verification_status", "verified")
      .maybeSingle();

    if (repoError) throw repoError;

    if (!repo) {
      return reply({
        authorized: false,
        error: "Repository is not verified",
      }, 403);
    }

    if (
      repo.owner.toLowerCase() !== repositoryOwner.toLowerCase() ||
      repo.repository_name !== repository.split("/")[1]
    ) {
      return reply({
        authorized: false,
        error: "GitHub repository ownership mismatch",
      }, 403);
    }

    // 5. Validate exact branch and workflow path.
    const expectedRef = `refs/heads/${repo.default_branch}`;

    const expectedWorkflowRef =
      `${repo.full_name}/${repo.workflow_path}@${expectedRef}`;

    if (
      ref !== expectedRef ||
      workflowRef !== expectedWorkflowRef
    ) {
      return reply({
        authorized: false,
        error: "Branch or workflow does not match verified repository",
      }, 403);
    }

    // 6. Resolve the bot instance and its UID.
    const { data: bot, error: botError } = await db
      .from("jarvis_bot_instances")
      .select("id,uid,status")
      .eq("id", repo.bot_id)
      .eq("owner_user_id", repo.owner_user_id)
      .maybeSingle();

    if (botError) throw botError;

    if (!bot || ["stopped", "error"].includes(bot.status)) {
      return reply({
        authorized: false,
        error: "Bot instance is not available",
      }, 409);
    }

    // 7. Require an existing, usable per-bot session.
    const { data: session, error: sessionError } = await db
      .from("jarvis_bot_session_state")
      .select("bot_id,session_id,status")
      .eq("bot_id", bot.id)
      .maybeSingle();

    if (sessionError) throw sessionError;

    if (
      !session ||
      !session.session_id ||
      session.status === "logged_out" ||
      session.status === "error"
    ) {
      return reply({
        authorized: false,
        error: "This Bot does not have a usable WhatsApp session",
      }, 409);
    }

    // 8. Create a unique worker identity for this GitHub run.
    const workerId =
      `gha-${repositoryId}-${runId}-${runAttempt}`;

    // 9. Register this run against the verified bot + repository.
    const { data: run, error: runError } = await db
      .from("jarvis_bot_worker_runs")
      .upsert({
        bot_id: bot.id,
        github_repository_id: repositoryId,
        github_run_id: runId,
        github_run_attempt: runAttempt,
        commit_sha: sha,
        branch_name: repo.default_branch,
        workflow_path: repo.workflow_path,
        status: "authorized",
        worker_instance_id: workerId,
        started_at: new Date().toISOString(),
        metadata: {
          event_name: eventName,
          workflow,
          repository: repo.full_name,
        },
      }, {
        onConflict:
          "github_repository_id,github_run_id,github_run_attempt",
      })
      .select("id")
      .single();

    if (runError) throw runError;

    // 10. Claim the lease for this Bot UID.
    const { data: claimed, error: leaseError } = await db.rpc(
      "jarvis_claim_bot_worker_lease",
      {
        p_bot_uid: bot.uid,
        p_worker_id: workerId,
        p_run_id: run.id,
        p_lease_seconds: 180,
      }
    );

    if (leaseError) throw leaseError;

    if (claimed !== true) {
      await db
        .from("jarvis_bot_worker_runs")
        .update({
          status: "rejected",
          error_message: "Another worker currently holds this Bot lease",
          finished_at: new Date().toISOString(),
        })
        .eq("id", run.id)
        .eq("bot_id", bot.id);

      return reply({
        authorized: false,
        error: "Another worker currently holds this Bot lease",
      }, 409);
    }

    // 11. Mark the run as active.
    const { error: updateRunError } = await db
      .from("jarvis_bot_worker_runs")
      .update({
        status: "running",
      })
      .eq("id", run.id)
      .eq("bot_id", bot.id);

    if (updateRunError) throw updateRunError;

    return reply({
      authorized: true,
      run_id: run.id,
      worker_instance_id: workerId,
      bot_uid: bot.uid,
      commit_sha: sha,
      lease_seconds: 180,
      repository: repo.full_name,
      branch: repo.default_branch,
    });

  } catch (error) {
    // Do not log tokens, session data, or secrets.
    console.error(
      "authorize-github-worker:",
      error instanceof Error ? error.message : "Unknown error"
    );

    return reply({
      authorized: false,
      error: "Repository authorization failed",
    }, 401);
  }
});
