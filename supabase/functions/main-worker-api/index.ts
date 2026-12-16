
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

// ============================================================
// J.A.R.V.I.S. MAIN WORKER API
// GitHub Actions -> Supabase Edge Function -> Main Bot
// ============================================================

const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "jarvis-main-bot";

const PAGE_SIZE = 500;
const MAX_AUTH_RECORDS = 20_000;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_AUTH_VALUE_LENGTH = 1_000_000;
const LEASE_SECONDS = 180;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

const jwks = createRemoteJWKSet(
  new URL(
    "https://token.actions.githubusercontent.com/.well-known/jwks"
  )
);

// ============================================================
// TYPES
// ============================================================

type ApiAction =
  | "heartbeat"
  | "release"
  | "session_status"
  | "auth_snapshot"
  | "auth_write"
  | "get_settings";

type AuthWriteRecord = {
  record_type: "creds" | "key";
  key_type: string;
  key_id: string;
  value: string | null;
};

type GitHubIdentity = {
  repositoryId: number;
  ownerId: number;
  repository: string;
  repositoryOwner: string;
  ref: string;
  workflowRef: string;
  eventName: string;
  sha: string;
  runId: number;
  runAttempt: number;
  workerId: string;
};

class ApiError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// ============================================================
// RESPONSE HELPERS
// ============================================================

function reply(
  data: unknown,
  status = 200
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

function success(data: unknown): Response {
  return reply({
    success: true,
    data
  });
}

function failure(
  message: string,
  status: number
): Response {
  return reply({
    success: false,
    error: message
  }, status);
}

// ============================================================
// VALIDATION HELPERS
// ============================================================

function isObject(
  value: unknown
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function requiredString(
  value: unknown,
  name: string,
  status = 401
): string {
  if (
    typeof value !== "string" ||
    value.length === 0
  ) {
    throw new ApiError(
      `Invalid ${name}`,
      status
    );
  }

  return value;
}

function safeInteger(
  value: unknown,
  name: string
): number {
  const number = Number(value);

  if (
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    throw new ApiError(
      `Invalid ${name}`,
      401
    );
  }

  return number;
}

function workerIdentity(
  repositoryId: number,
  runId: number,
  attempt: number
): string {
  return `gha-${repositoryId}-${runId}-${attempt}`;
}

function isValidSha(value: string): boolean {
  return /^[a-fA-F0-9]{40}$/.test(value);
}

// ============================================================
// SUPABASE ADMIN CLIENT
// ============================================================

function getSupabaseClient() {
  const supabaseUrl =
    Deno.env.get("SUPABASE_URL");

  let secretKey =
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  const secretKeysRaw =
    Deno.env.get("SUPABASE_SECRET_KEYS");

  if (secretKeysRaw) {
    try {
      const parsed = JSON.parse(secretKeysRaw);

      if (
        isObject(parsed) &&
        typeof parsed.default === "string"
      ) {
        secretKey = parsed.default;
      }
    } catch {
      throw new Error(
        "Supabase server key configuration is invalid"
      );
    }
  }

  if (!supabaseUrl || !secretKey) {
    throw new Error(
      "Supabase server credentials are unavailable"
    );
  }

  return createClient(
    supabaseUrl,
    secretKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    }
  );
}

// ============================================================
// GITHUB OIDC VALIDATION
// ============================================================

async function verifyGitHubIdentity(
  req: Request
): Promise<GitHubIdentity> {
  const authorization =
    req.headers.get("authorization") ?? "";

  const token =
    authorization.match(/^Bearer\s+(.+)$/i)?.[1];

  if (!token) {
    throw new ApiError(
      "Missing GitHub OIDC token",
      401
    );
  }

  let payload;

  try {
    const verified = await jwtVerify(
      token,
      jwks,
      {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ["RS256"],
        clockTolerance: 5
      }
    );

    payload = verified.payload;
  } catch {
    throw new ApiError(
      "GitHub OIDC verification failed",
      401
    );
  }

  const repositoryId = safeInteger(
    payload.repository_id,
    "repository_id"
  );

  const ownerId = safeInteger(
    payload.repository_owner_id,
    "repository_owner_id"
  );

  const runId = safeInteger(
    payload.run_id,
    "run_id"
  );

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

  const ref = requiredString(
    payload.ref,
    "ref"
  );

  const workflowRef = requiredString(
    payload.workflow_ref,
    "workflow_ref"
  );

  const eventName = requiredString(
    payload.event_name,
    "event_name"
  );

  const sha = requiredString(
    payload.sha,
    "sha"
  );

  if (!isValidSha(sha)) {
    throw new ApiError(
      "Invalid GitHub commit SHA",
      401
    );
  }

  if (
    !["workflow_dispatch", "schedule"].includes(eventName)
  ) {
    throw new ApiError(
      "GitHub workflow event is not permitted",
      403
    );
  }

  const workerId = workerIdentity(
    repositoryId,
    runId,
    runAttempt
  );

  return {
    repositoryId,
    ownerId,
    repository,
    repositoryOwner,
    ref,
    workflowRef,
    eventName,
    sha,
    runId,
    runAttempt,
    workerId
  };
}

// ============================================================
// VERIFIED REPOSITORY VALIDATION
// ============================================================

async function verifyRepository(
  db: ReturnType<typeof createClient>,
  identity: GitHubIdentity
) {
  const { data: repo, error } = await db
    .from("jarvis_worker_repositories")
    .select(
      [
        "github_repository_id",
        "github_owner_id",
        "owner",
        "repository_name",
        "full_name",
        "worker_role",
        "default_branch",
        "workflow_path",
        "verification_status"
      ].join(",")
    )
    .eq(
      "github_repository_id",
      identity.repositoryId
    )
    .eq(
      "github_owner_id",
      identity.ownerId
    )
    .eq(
      "full_name",
      identity.repository
    )
    .eq(
      "worker_role",
      "main_bot"
    )
    .eq(
      "verification_status",
      "verified"
    )
    .maybeSingle();

  if (error) throw error;

  if (!repo) {
    throw new ApiError(
      "Repository is not verified for Main Bot",
      403
    );
  }

  if (
    repo.owner.toLowerCase() !==
      identity.repositoryOwner.toLowerCase() ||
    repo.repository_name !==
      identity.repository.split("/")[1]
  ) {
    throw new ApiError(
      "GitHub repository ownership mismatch",
      403
    );
  }

  const expectedRef =
    `refs/heads/${repo.default_branch}`;

  const expectedWorkflowRef =
    `${repo.full_name}/${repo.workflow_path}@${expectedRef}`;

  if (
    identity.ref !== expectedRef ||
    identity.workflowRef !== expectedWorkflowRef
  ) {
    throw new ApiError(
      "Branch or workflow does not match verified repository",
      403
    );
  }

  return repo;
}

// ============================================================
// GITHUB RUN VALIDATION
// ============================================================

async function verifyRun(
  db: ReturnType<typeof createClient>,
  identity: GitHubIdentity,
  repo: Record<string, unknown>
) {
  const { data: run, error } = await db
    .from("jarvis_worker_runs")
    .select(
      [
        "id",
        "github_repository_id",
        "github_run_id",
        "github_run_attempt",
        "worker_role",
        "commit_sha",
        "branch_name",
        "workflow_path",
        "status",
        "worker_instance_id"
      ].join(",")
    )
    .eq(
      "github_repository_id",
      identity.repositoryId
    )
    .eq(
      "github_run_id",
      identity.runId
    )
    .eq(
      "github_run_attempt",
      identity.runAttempt
    )
    .maybeSingle();

  if (error) throw error;

  if (!run) {
    throw new ApiError(
      "Authorized GitHub run record was not found",
      403
    );
  }

  if (
    Number(run.github_repository_id) !==
      identity.repositoryId ||
    Number(run.github_run_id) !==
      identity.runId ||
    Number(run.github_run_attempt) !==
      identity.runAttempt ||
    run.worker_role !== "main_bot" ||
    run.commit_sha !== identity.sha ||
    run.branch_name !== repo.default_branch ||
    run.workflow_path !== repo.workflow_path ||
    run.worker_instance_id !== identity.workerId ||
    !["authorized", "running"].includes(run.status)
  ) {
    throw new ApiError(
      "GitHub run identity mismatch",
      403
    );
  }

  return run;
}

// ============================================================
// WORKER LEASE VALIDATION
// ============================================================

async function verifyLease(
  db: ReturnType<typeof createClient>,
  run: Record<string, unknown>,
  identity: GitHubIdentity,
  allowExpired = false
) {
  const { data: control, error } = await db
    .from("jarvis_main_worker_control")
    .select(
      [
        "worker_status",
        "lease_owner",
        "active_run_id",
        "lease_expires_at",
        "stop_requested"
      ].join(",")
    )
    .eq("id", 1)
    .single();

  if (error) throw error;

  if (
    control.lease_owner !== identity.workerId ||
    control.active_run_id !== run.id ||
    !["running", "stopping"].includes(
      control.worker_status
    )
  ) {
    throw new ApiError(
      "Worker lease ownership mismatch",
      409
    );
  }

  const expiresAt = control.lease_expires_at
    ? new Date(control.lease_expires_at).getTime()
    : 0;

  const expired =
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now();

  if (expired && !allowExpired) {
    throw new ApiError(
      "Worker lease expired",
      409
    );
  }

  return {
    control,
    expired
  };
}

// ============================================================
// ENCRYPTION
// AES-256-GCM
// Compatible with existing Railway SESSION_SECRET format
// ============================================================

async function getEncryptionKey(): Promise<CryptoKey> {
  const hex =
    Deno.env.get("JARVIS_SESSION_ENCRYPTION_KEY") ?? "";

  if (!/^[a-fA-F0-9]{64}$/.test(hex)) {
    throw new Error(
      "Session encryption key is not configured correctly"
    );
  }

  const bytes = new Uint8Array(
    hex.match(/.{2}/g)!.map(
      part => parseInt(part, 16)
    )
  );

  return crypto.subtle.importKey(
    "raw",
    bytes,
    {
      name: "AES-GCM"
    },
    false,
    ["encrypt", "decrypt"]
  );
}

function decodeBase64(
  value: string
): Uint8Array {
  const binary = atob(value);

  return Uint8Array.from(
    binary,
    character => character.charCodeAt(0)
  );
}

function encodeBase64(
  value: Uint8Array
): string {
  let binary = "";

  for (const byte of value) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

async function encryptRecord(
  value: string
): Promise<{
  ciphertext: string;
  iv: string;
  auth_tag: string;
}> {
  const key = await getEncryptionKey();

  const iv = crypto.getRandomValues(
    new Uint8Array(12)
  );

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        tagLength: 128
      },
      key,
      new TextEncoder().encode(value)
    )
  );

  const ciphertext =
    encrypted.slice(0, encrypted.length - 16);

  const authTag =
    encrypted.slice(encrypted.length - 16);

  return {
    ciphertext: encodeBase64(ciphertext),
    iv: encodeBase64(iv),
    auth_tag: encodeBase64(authTag)
  };
}

async function decryptRecord(
  row: {
    ciphertext: string;
    iv: string;
    auth_tag: string;
  }
): Promise<string> {
  const key = await getEncryptionKey();

  const iv = decodeBase64(row.iv);
  const ciphertext = decodeBase64(row.ciphertext);
  const authTag = decodeBase64(row.auth_tag);

  if (
    iv.length !== 12 ||
    authTag.length !== 16
  ) {
    throw new Error(
      "Invalid encrypted Auth State record"
    );
  }

  const combined = new Uint8Array(
    ciphertext.length + authTag.length
  );

  combined.set(ciphertext, 0);
  combined.set(authTag, ciphertext.length);

  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      tagLength: 128
    },
    key,
    combined
  );

  return new TextDecoder().decode(decrypted);
}

// ============================================================
// AUTH SNAPSHOT
// ============================================================

async function getAuthSnapshot(
  db: ReturnType<typeof createClient>
) {
  const { data: session, error: sessionError } =
    await db
      .from("jarvis_session_state")
      .select("session_id,status")
      .eq("id", 1)
      .single();

  if (sessionError) throw sessionError;

  if (
    !session.session_id ||
    session.status === "logged_out"
  ) {
    throw new ApiError(
      "WhatsApp session is not available",
      409
    );
  }

  const rows: Array<{
    record_type: string;
    key_type: string;
    key_id: string;
    value: string;
  }> = [];

  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from("jarvis_auth_state")
      .select(
        "record_type,key_type,key_id,ciphertext,iv,auth_tag"
      )
      .eq(
        "session_id",
        session.session_id
      )
      .order(
        "record_type",
        { ascending: true }
      )
      .order(
        "key_type",
        { ascending: true }
      )
      .order(
        "key_id",
        { ascending: true }
      )
      .range(
        offset,
        offset + PAGE_SIZE - 1
      );

    if (error) throw error;

    const page = data ?? [];

    for (const row of page) {
      rows.push({
        record_type: row.record_type,
        key_type: row.key_type,
        key_id: row.key_id,
        value: await decryptRecord(row)
      });

      if (rows.length > MAX_AUTH_RECORDS) {
        throw new ApiError(
          "Auth State record limit exceeded",
          413
        );
      }
    }

    if (page.length < PAGE_SIZE) break;

    offset += PAGE_SIZE;
  }

  const creds = rows.find(
    row =>
      row.record_type === "creds" &&
      row.key_type === "creds" &&
      row.key_id === "main"
  );

  if (!creds) {
    throw new ApiError(
      "WhatsApp credentials were not found",
      409
    );
  }

  return {
    session_id: session.session_id,
    creds: creds.value,
    keys: rows
      .filter(row => row.record_type === "key")
      .map(row => ({
        key_type: row.key_type,
        key_id: row.key_id,
        value: row.value
      }))
  };
}

// ============================================================
// AUTH WRITE
// ============================================================

async function writeAuthRecords(
  db: ReturnType<typeof createClient>,
  records: unknown
) {
  if (
    !Array.isArray(records) ||
    records.length < 1 ||
    records.length > 100
  ) {
    throw new ApiError(
      "Invalid Auth State batch",
      400
    );
  }

  const { data: session, error: sessionError } =
    await db
      .from("jarvis_session_state")
      .select("session_id")
      .eq("id", 1)
      .single();

  if (sessionError) throw sessionError;

  if (!session.session_id) {
    throw new ApiError(
      "Session ID is missing",
      409
    );
  }

  const upserts: Array<Record<string, unknown>> = [];
  const deletions: AuthWriteRecord[] = [];

  for (const raw of records) {
    if (!isObject(raw)) {
      throw new ApiError(
        "Invalid Auth State record",
        400
      );
    }

    const record = raw as unknown as AuthWriteRecord;

    if (
      !["creds", "key"].includes(record.record_type) ||
      typeof record.key_type !== "string" ||
      typeof record.key_id !== "string" ||
      record.key_type.length < 1 ||
      record.key_type.length > 100 ||
      record.key_id.length < 1 ||
      record.key_id.length > 500
    ) {
      throw new ApiError(
        "Invalid Auth State record metadata",
        400
      );
    }

    if (
      record.record_type === "creds" &&
      (
        record.key_type !== "creds" ||
        record.key_id !== "main"
      )
    ) {
      throw new ApiError(
        "Invalid credentials record identifier",
        400
      );
    }

    // Never permit deletion of the main credentials record.
    if (
      record.record_type === "creds" &&
      record.value === null
    ) {
      throw new ApiError(
        "Credentials deletion is forbidden",
        403
      );
    }

    if (record.value === null) {
      deletions.push(record);
      continue;
    }

    if (
      typeof record.value !== "string" ||
      record.value.length > MAX_AUTH_VALUE_LENGTH
    ) {
      throw new ApiError(
        "Invalid Auth State value",
        413
      );
    }

    const encrypted = await encryptRecord(
      record.value
    );

    upserts.push({
      session_id: session.session_id,
      record_type: record.record_type,
      key_type: record.key_type,
      key_id: record.key_id,
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      auth_tag: encrypted.auth_tag,
      updated_at: new Date().toISOString()
    });
  }

  // Save encrypted records.
  if (upserts.length > 0) {
    const { error } = await db
      .from("jarvis_auth_state")
      .upsert(
        upserts,
        {
          onConflict:
            "session_id,record_type,key_type,key_id"
        }
      );

    if (error) throw error;
  }

  // Delete Signal / encryption keys only.
  // Credentials are never deleted here.
  for (const record of deletions) {
    const { error } = await db
      .from("jarvis_auth_state")
      .delete()
      .eq(
        "session_id",
        session.session_id
      )
      .eq(
        "record_type",
        "key"
      )
      .eq(
        "key_type",
        record.key_type
      )
      .eq(
        "key_id",
        record.key_id
      );

    if (error) throw error;
  }

  const savedAt = new Date().toISOString();

  const { error: updateError } = await db
    .from("jarvis_session_state")
    .update({
      last_saved_at: savedAt,
      updated_at: savedAt
    })
    .eq("id", 1)
    .eq(
      "session_id",
      session.session_id
    );

  if (updateError) throw updateError;

  return {
    saved: upserts.length,
    deleted: deletions.length
  };
}

// ============================================================
// HEARTBEAT
// ============================================================

async function handleHeartbeat(
  db: ReturnType<typeof createClient>,
  identity: GitHubIdentity
) {
  const { data: renewed, error } =
    await db.rpc(
      "jarvis_renew_main_worker_lease",
      {
        p_worker_id: identity.workerId,
        p_lease_seconds: LEASE_SECONDS
      }
    );

  if (error) throw error;

  if (renewed !== true) {
    throw new ApiError(
      "Worker lease renewal failed",
      409
    );
  }

  const { data: control, error: controlError } =
    await db
      .from("jarvis_main_worker_control")
      .select(
        "stop_requested,worker_status,lease_owner,active_run_id"
      )
      .eq("id", 1)
      .single();

  if (controlError) throw controlError;

  if (
    control.lease_owner !== identity.workerId ||
    !["running", "stopping"].includes(
      control.worker_status
    )
  ) {
    throw new ApiError(
      "Worker lease ownership changed",
      409
    );
  }

  return {
    renewed: true,
    stop_requested:
      control.stop_requested === true
  };
}

// ============================================================
// SESSION STATUS
// ============================================================

async function updateSessionStatus(
  db: ReturnType<typeof createClient>,
  body: Record<string, unknown>
) {
  const allowedStatuses = [
    "connecting",
    "connected",
    "disconnected",
    "logged_out",
    "error"
  ];

  if (
    typeof body.status !== "string" ||
    !allowedStatuses.includes(body.status)
  ) {
    throw new ApiError(
      "Invalid WhatsApp session status",
      400
    );
  }

  const now = new Date().toISOString();

  const update: Record<string, unknown> = {
    status: body.status,
    updated_at: now
  };

  if (body.status === "connected") {
    update.connected_at = now;

    if (
      body.account_jid !== undefined &&
      body.account_jid !== null
    ) {
      if (
        typeof body.account_jid !== "string" ||
        body.account_jid.length > 150
      ) {
        throw new ApiError(
          "Invalid account identifier",
          400
        );
      }

      update.account_jid = body.account_jid;
    }
  }

  if (body.status === "logged_out") {
    update.account_jid = null;
  }

  const { data, error } = await db
    .from("jarvis_session_state")
    .update(update)
    .eq("id", 1)
    .select("id")
    .maybeSingle();

  if (error) throw error;

  if (!data) {
    throw new ApiError(
      "WhatsApp session state row was not found",
      409
    );
  }

  return {
    updated: true,
    status: body.status
  };
}

// ============================================================
// RELEASE WORKER
// ============================================================

async function releaseWorker(
  db: ReturnType<typeof createClient>,
  run: Record<string, unknown>,
  identity: GitHubIdentity,
  body: Record<string, unknown>
) {
  const finalStatus =
    body.final_status === "error"
      ? "error"
      : "idle";

  // The caller must own the exact active run.
  // Expired leases may still be released by their owner.
  await verifyLease(
    db,
    run,
    identity,
    true
  );

  const { data: released, error } =
    await db.rpc(
      "jarvis_release_main_worker_lease",
      {
        p_worker_id: identity.workerId,
        p_final_status: finalStatus
      }
    );

  if (error) throw error;

  if (released !== true) {
    throw new ApiError(
      "Worker lease release failed",
      409
    );
  }

  const now = new Date().toISOString();

  const { error: runError } = await db
    .from("jarvis_worker_runs")
    .update({
      status:
        finalStatus === "error"
          ? "failed"
          : "completed",
      finished_at: now
    })
    .eq("id", run.id)
    .eq("worker_instance_id", identity.workerId);

  if (runError) {
    // Lease is already released. Report the history
    // update failure without trying to release again.
    throw runError;
  }

  return {
    released: true,
    final_status: finalStatus
  };
}

// ============================================================
// SAFE SETTINGS
// Only explicitly approved non-secret settings are returned.
// Add new keys here after reviewing their contents.
// ============================================================

const SAFE_SETTING_KEYS = new Set([
  "bot_enabled",
  "command_prefix",
  "maintenance_mode",
  "auto_reply_enabled",
  "movie_notifications_enabled",
  "notification_message",
  "admin_only_mode",
  "allowed_groups"
]);

async function getSafeSettings(
  db: ReturnType<typeof createClient>
) {
  const { data, error } = await db
    .from("jarvis_bot_settings")
    .select("setting_key,setting_value");

  if (error) throw error;

  return (data ?? []).filter(
    row =>
      SAFE_SETTING_KEYS.has(row.setting_key)
  );
}

// ============================================================
// REQUEST BODY
// ============================================================

async function readRequestBody(
  req: Request
): Promise<Record<string, unknown>> {
  const contentLength =
    Number(req.headers.get("content-length") ?? "0");

  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_REQUEST_BYTES
  ) {
    throw new ApiError(
      "Request body is too large",
      413
    );
  }

  let body: unknown;

  try {
    body = await req.json();
  } catch {
    throw new ApiError(
      "Invalid JSON request body",
      400
    );
  }

  if (!isObject(body)) {
    throw new ApiError(
      "Invalid request body",
      400
    );
  }

  return body;
}

// ============================================================
// MAIN REQUEST HANDLER
// ============================================================

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(
      "ok",
      { headers: corsHeaders }
    );
  }

  if (req.method !== "POST") {
    return failure(
      "Method not allowed",
      405
    );
  }

  try {
    // 1. Verify GitHub OIDC identity.
    const identity =
      await verifyGitHubIdentity(req);

    // 2. Create server-side Supabase client.
    const db = getSupabaseClient();

    // 3. Verify repository identity and policy.
    const repo = await verifyRepository(
      db,
      identity
    );

    // 4. Verify exact authorized GitHub run.
    const run = await verifyRun(
      db,
      identity,
      repo
    );

    // 5. Read action.
    const body = await readRequestBody(req);

    const action = requiredString(
      body.action,
      "action",
      400
    ) as ApiAction;

    const allowedActions: ApiAction[] = [
      "heartbeat",
      "release",
      "session_status",
      "auth_snapshot",
      "auth_write",
      "get_settings"
    ];

    if (!allowedActions.includes(action)) {
      return failure(
        "Unknown worker action",
        400
      );
    }

    // 6. Verify active lease.
    // Release is the only action allowed to run
    // after the matching lease has expired.
    if (action !== "release") {
      await verifyLease(
        db,
        run,
        identity,
        false
      );
    }

    // 7. Mark authorized run as running.
    if (
      run.status === "authorized" &&
      action !== "release"
    ) {
      const { error } = await db
        .from("jarvis_worker_runs")
        .update({
          status: "running"
        })
        .eq("id", run.id)
        .eq("status", "authorized");

      if (error) throw error;
    }

    // ========================================================
    // ACTION: HEARTBEAT
    // ========================================================

    if (action === "heartbeat") {
      const result = await handleHeartbeat(
        db,
        identity
      );

      return success(result);
    }

    // ========================================================
    // ACTION: RELEASE
    // ========================================================

    if (action === "release") {
      const result = await releaseWorker(
        db,
        run,
        identity,
        body
      );

      return success(result);
    }

    // ========================================================
    // ACTION: SESSION STATUS
    // ========================================================

    if (action === "session_status") {
      const result = await updateSessionStatus(
        db,
        body
      );

      return success(result);
    }

    // ========================================================
    // ACTION: AUTH SNAPSHOT
    // ========================================================

    if (action === "auth_snapshot") {
      const result = await getAuthSnapshot(db);

      return success(result);
    }

    // ========================================================
    // ACTION: AUTH WRITE
    // ========================================================

    if (action === "auth_write") {
      const result = await writeAuthRecords(
        db,
        body.records
      );

      return success(result);
    }

    // ========================================================
    // ACTION: GET SETTINGS
    // ========================================================

    if (action === "get_settings") {
      const result = await getSafeSettings(db);

      return success(result);
    }

    return failure(
      "Unsupported worker action",
      400
    );

  } catch (error) {
    if (error instanceof ApiError) {
      return failure(
        error.message,
        error.status
      );
    }

    // Never log tokens, credentials, encryption keys,
    // decrypted Auth State or request bodies.
    console.error(
      "main-worker-api internal error:",
      error instanceof Error
        ? error.message
        : "Unknown error"
    );

    return failure(
      "Main Worker API request failed",
      500
    );
  }
});
