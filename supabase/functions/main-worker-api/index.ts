import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";
import {
  handleMovieDeliveryAction,
  type WorkerDb
} from "./delivery-tasks.ts";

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
  new URL("https://token.actions.githubusercontent.com/.well-known/jwks")
);

type ApiAction =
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

type AuthWriteRecord = {
  record_type: "creds" | "key";
  key_type: string;
  key_id: string;
  value: string | null;
};

type VerifiedRepository = {
  id: string;
  bot_id: string;
  owner_user_id: string;
  github_repository_id: number;
  github_owner_id: number;
  owner: string;
  repository_name: string;
  full_name: string;
  default_branch: string;
  workflow_path: string;
  verification_status: string;
};

type VerifiedBot = {
  id: string;
  uid: string;
  owner_user_id: string;
  status: string;
};

type VerifiedRun = {
  id: string;
  bot_id: string;
  github_repository_id: number;
  github_run_id: number;
  github_run_attempt: number;
  commit_sha: string;
  branch_name: string;
  workflow_path: string;
  status: string;
  worker_instance_id: string;
};

class ApiError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

function success(data: unknown): Response {
  return reply({ success: true, data });
}

function failure(message: string, status: number): Response {
  return reply({ success: false, error: message }, status);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string, status = 401): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ApiError(`Invalid ${name}`, status);
  }
  return value;
}

function safeInteger(value: unknown, name: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new ApiError(`Invalid ${name}`, 401);
  }
  return result;
}

function workerIdentity(repositoryId: number, runId: number, attempt: number): string {
  return `gha-${repositoryId}-${runId}-${attempt}`;
}

function getSupabaseClient(): WorkerDb {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  let secretKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");

  if (secretKeysRaw) {
    try {
      const parsed: unknown = JSON.parse(secretKeysRaw);
      if (isObject(parsed) && typeof parsed.default === "string") {
        secretKey = parsed.default;
      }
    } catch {
      throw new Error("Supabase server key configuration is invalid");
    }
  }

  if (!supabaseUrl || !secretKey) {
    throw new Error("Supabase server credentials are unavailable");
  }

  return createClient<any, "public">(supabaseUrl, secretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
}

// Convert typed-array views into a standalone ArrayBuffer accepted by WebCrypto.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

// ============================================================
// GITHUB OIDC IDENTITY
// ============================================================

async function verifyGitHubIdentity(req: Request): Promise<GitHubIdentity> {
  const authorization = req.headers.get("authorization") ?? "";
  const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];

  if (!token) throw new ApiError("Missing GitHub OIDC token", 401);

  let payload;
  try {
    const verified = await jwtVerify(token, jwks, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
      clockTolerance: 5
    });
    payload = verified.payload;
  } catch {
    throw new ApiError("GitHub OIDC verification failed", 401);
  }

  const repositoryId = safeInteger(payload.repository_id, "repository_id");
  const ownerId = safeInteger(payload.repository_owner_id, "repository_owner_id");
  const runId = safeInteger(payload.run_id, "run_id");
  const runAttempt = safeInteger(payload.run_attempt, "run_attempt");
  const repository = requiredString(payload.repository, "repository");
  const repositoryOwner = requiredString(payload.repository_owner, "repository_owner");
  const ref = requiredString(payload.ref, "ref");
  const workflowRef = requiredString(payload.workflow_ref, "workflow_ref");
  const eventName = requiredString(payload.event_name, "event_name");
  const sha = requiredString(payload.sha, "sha");

  if (!/^[a-f0-9]{40}$/i.test(sha)) {
    throw new ApiError("Invalid GitHub commit SHA", 401);
  }
  if (eventName !== "workflow_dispatch") {
    throw new ApiError("GitHub workflow event is not permitted", 403);
  }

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
    workerId: workerIdentity(repositoryId, runId, runAttempt)
  };
}

// ============================================================
// VERIFIED REPOSITORY -> BOT INSTANCE
// Resolve the active alias, then verify its canonical repository row.
// ============================================================

async function verifyRepository(
  db: WorkerDb,
  identity: GitHubIdentity
): Promise<{ repo: VerifiedRepository; bot: VerifiedBot }> {
  const { data: repositoryAlias, error: aliasError } = await db
    .from("jarvis_bot_github_repository_ids")
    .select("repository_record_id,github_repository_id,github_owner_id,full_name,is_active")
    .eq("github_repository_id", identity.repositoryId)
    .eq("github_owner_id", identity.ownerId)
    .eq("full_name", identity.repository)
    .eq("is_active", true)
    .maybeSingle();

  if (aliasError) throw aliasError;
  if (!repositoryAlias) {
    throw new ApiError("Repository is not verified for this Bot", 403);
  }

  const { data: repo, error } = await db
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
    .eq("id", repositoryAlias.repository_record_id)
    .eq("github_owner_id", identity.ownerId)
    .eq("full_name", identity.repository)
    .eq("verification_status", "verified")
    .maybeSingle();

  if (error) throw error;
  if (!repo) {
    throw new ApiError("Repository is not verified for this Bot", 403);
  }

  if (
    repo.owner.toLowerCase() !== identity.repositoryOwner.toLowerCase() ||
    repo.repository_name !== identity.repository.split("/")[1]
  ) {
    throw new ApiError("GitHub repository ownership mismatch", 403);
  }

  const expectedRef = `refs/heads/${repo.default_branch}`;
  const expectedWorkflowRef = `${repo.full_name}/${repo.workflow_path}@${expectedRef}`;

  if (
    identity.ref !== expectedRef ||
    identity.workflowRef !== expectedWorkflowRef
  ) {
    throw new ApiError("Branch or workflow does not match verified repository", 403);
  }

  const { data: bot, error: botError } = await db
    .from("jarvis_bot_instances")
    .select("id,uid,owner_user_id,status")
    .eq("id", repo.bot_id)
    .eq("owner_user_id", repo.owner_user_id)
    .maybeSingle();

  if (botError) throw botError;
  if (!bot || ["stopped", "error"].includes(bot.status)) {
    throw new ApiError("Bot instance is not available", 409);
  }

  return { repo: repo as VerifiedRepository, bot: bot as VerifiedBot };
}

// ============================================================
// VERIFIED GITHUB RUN
// ============================================================

async function verifyRun(
  db: WorkerDb,
  identity: GitHubIdentity,
  repo: VerifiedRepository
): Promise<VerifiedRun> {
  const { data: run, error } = await db
    .from("jarvis_bot_worker_runs")
    .select(`
      id,
      bot_id,
      github_repository_id,
      github_run_id,
      github_run_attempt,
      commit_sha,
      branch_name,
      workflow_path,
      status,
      worker_instance_id
    `)
    .eq("bot_id", repo.bot_id)
    .eq("github_repository_id", identity.repositoryId)
    .eq("github_run_id", identity.runId)
    .eq("github_run_attempt", identity.runAttempt)
    .maybeSingle();

  if (error) throw error;
  if (!run) {
    throw new ApiError("Authorized GitHub run record was not found", 403);
  }

  if (
    Number(run.github_repository_id) !== identity.repositoryId ||
    Number(run.github_run_id) !== identity.runId ||
    Number(run.github_run_attempt) !== identity.runAttempt ||
    run.commit_sha !== identity.sha ||
    run.branch_name !== repo.default_branch ||
    run.workflow_path !== repo.workflow_path ||
    run.worker_instance_id !== identity.workerId ||
    !["authorized", "running"].includes(run.status)
  ) {
    throw new ApiError("GitHub run identity mismatch", 403);
  }

  return run as VerifiedRun;
}

// ============================================================
// PER-BOT LEASE VALIDATION
// ============================================================

async function verifyLease(
  db: WorkerDb,
  run: VerifiedRun,
  identity: GitHubIdentity,
  allowExpired = false
) {
  const { data: control, error } = await db
    .from("jarvis_bot_worker_control")
    .select("worker_status,lease_owner,active_run_id,lease_expires_at,stop_requested")
    .eq("bot_id", run.bot_id)
    .maybeSingle();

  if (error) throw error;

  if (
    !control ||
    control.lease_owner !== identity.workerId ||
    control.active_run_id !== run.id ||
    !["running", "stopping"].includes(control.worker_status)
  ) {
    throw new ApiError("Worker lease ownership mismatch", 409);
  }

  const expiresAt = control.lease_expires_at
    ? new Date(control.lease_expires_at).getTime()
    : 0;
  const expired = !Number.isFinite(expiresAt) || expiresAt <= Date.now();

  if (expired && !allowExpired) {
    throw new ApiError("Worker lease expired", 409);
  }

  return { control, expired };
}

// ============================================================
// SESSION RESOLUTION
// ============================================================

async function getBotSession(db: WorkerDb, botId: string) {
  const { data: session, error } = await db
    .from("jarvis_bot_session_state")
    .select("bot_id,session_id,status")
    .eq("bot_id", botId)
    .maybeSingle();

  if (error) throw error;
  if (!session || !session.session_id || session.status === "logged_out") {
    throw new ApiError("WhatsApp session is not available", 409);
  }

  return session;
}

// ============================================================
// AES-256-GCM ENCRYPTION
// Compatible with Railway Worker Base64 fields.
// ============================================================

let encryptionKeyPromise: Promise<CryptoKey> | null = null;

async function getEncryptionKey(): Promise<CryptoKey> {
  if (encryptionKeyPromise) return await encryptionKeyPromise;

  const hex = Deno.env.get("JARVIS_SESSION_ENCRYPTION_KEY") ?? "";
  if (!/^[a-fA-F0-9]{64}$/.test(hex)) {
    throw new Error("Session encryption key is not configured correctly");
  }

  const bytes = new Uint8Array(
    hex.match(/.{2}/g)!.map((part) => parseInt(part, 16))
  );
  const pendingKey = crypto.subtle.importKey(
    "raw",
    toArrayBuffer(bytes),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );

  encryptionKeyPromise = pendingKey;
  try {
    return await pendingKey;
  } catch (error) {
    if (encryptionKeyPromise === pendingKey) encryptionKeyPromise = null;
    throw error;
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function encryptRecord(value: string) {
  const key = await getEncryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(value);

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), tagLength: 128 },
      key,
      toArrayBuffer(plaintext)
    )
  );

  return {
    ciphertext: encodeBase64(encrypted.slice(0, encrypted.length - 16)),
    iv: encodeBase64(iv),
    auth_tag: encodeBase64(encrypted.slice(encrypted.length - 16))
  };
}

async function decryptRecord(row: {
  ciphertext: string;
  iv: string;
  auth_tag: string;
}): Promise<string> {
  const key = await getEncryptionKey();
  const iv = decodeBase64(row.iv);
  const ciphertext = decodeBase64(row.ciphertext);
  const authTag = decodeBase64(row.auth_tag);

  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("Invalid encrypted Auth State record");
  }

  const combined = new Uint8Array(ciphertext.length + authTag.length);
  combined.set(ciphertext, 0);
  combined.set(authTag, ciphertext.length);

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv), tagLength: 128 },
    key,
    toArrayBuffer(combined)
  );

  return new TextDecoder().decode(decrypted);
}

// ============================================================
// AUTH SNAPSHOT - BOT-SPECIFIC
// ============================================================

async function getAuthSnapshot(db: WorkerDb, botId: string) {
  const session = await getBotSession(db, botId);
  const rows: Array<{
    record_type: string;
    key_type: string;
    key_id: string;
    value: string;
  }> = [];

  let offset = 0;

  while (true) {
    const { data, error } = await db
      .from("jarvis_bot_auth_state")
      .select("record_type,key_type,key_id,ciphertext,iv,auth_tag")
      .eq("bot_id", botId)
      .eq("session_id", session.session_id)
      .order("record_type", { ascending: true })
      .order("key_type", { ascending: true })
      .order("key_id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) throw error;
    const page = data ?? [];

    if (rows.length + page.length > MAX_AUTH_RECORDS) {
      throw new ApiError("Auth State record limit exceeded", 413);
    }

    const decryptedPage = await Promise.all(
      page.map(async (row) => ({
        record_type: row.record_type,
        key_type: row.key_type,
        key_id: row.key_id,
        value: await decryptRecord(row)
      }))
    );

    rows.push(...decryptedPage);
    if (page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  const creds = rows.find((row) =>
    row.record_type === "creds" &&
    row.key_type === "creds" &&
    row.key_id === "main"
  );

  if (!creds) {
    throw new ApiError("WhatsApp credentials were not found", 409);
  }

  return {
    session_id: session.session_id,
    creds: creds.value,
    keys: rows
      .filter((row) => row.record_type === "key")
      .map((row) => ({
        key_type: row.key_type,
        key_id: row.key_id,
        value: row.value
      }))
  };
}

// ============================================================
// AUTH WRITE - BOT-SPECIFIC
// ============================================================

async function writeAuthRecords(
  db: WorkerDb,
  botId: string,
  records: unknown
) {
  if (!Array.isArray(records) || records.length < 1 || records.length > 100) {
    throw new ApiError("Invalid Auth State batch", 400);
  }

  const session = await getBotSession(db, botId);
  const validatedRecords: AuthWriteRecord[] = [];
  const deletions: AuthWriteRecord[] = [];

  for (const raw of records) {
    if (!isObject(raw)) throw new ApiError("Invalid Auth State record", 400);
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
      throw new ApiError("Invalid Auth State record metadata", 400);
    }

    if (
      record.record_type === "creds" &&
      (record.key_type !== "creds" || record.key_id !== "main")
    ) {
      throw new ApiError("Invalid credentials record identifier", 400);
    }

    if (record.record_type === "creds" && record.value === null) {
      throw new ApiError("Credentials deletion is forbidden", 403);
    }

    if (record.value === null) {
      if (record.record_type !== "key") {
        throw new ApiError("Invalid Auth State deletion", 403);
      }
      deletions.push(record);
      continue;
    }

    if (
      typeof record.value !== "string" ||
      record.value.length > MAX_AUTH_VALUE_LENGTH
    ) {
      throw new ApiError("Invalid Auth State value", 413);
    }

    validatedRecords.push(record);
  }

  const savedAt = new Date().toISOString();
  const encryptedRecords = await Promise.all(
    validatedRecords.map(async (record) => {
      const encrypted = await encryptRecord(record.value!);
      return {
        bot_id: botId,
        session_id: session.session_id,
        record_type: record.record_type,
        key_type: record.key_type,
        key_id: record.key_id,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        auth_tag: encrypted.auth_tag,
        updated_at: savedAt
      };
    })
  );

  if (encryptedRecords.length > 0) {
    const { error } = await db
      .from("jarvis_bot_auth_state")
      .upsert(encryptedRecords, {
        onConflict: "bot_id,session_id,record_type,key_type,key_id"
      });
    if (error) throw error;
  }

  // Keep upsert-before-delete ordering.
  const deletionsByType = new Map<string, Set<string>>();
  for (const record of deletions) {
    let keyIds = deletionsByType.get(record.key_type);
    if (!keyIds) {
      keyIds = new Set<string>();
      deletionsByType.set(record.key_type, keyIds);
    }
    keyIds.add(record.key_id);
  }

  for (const [keyType, keyIds] of deletionsByType) {
    const ids = [...keyIds];
    if (ids.length === 0) continue;

    const { error } = await db
      .from("jarvis_bot_auth_state")
      .delete()
      .eq("bot_id", botId)
      .eq("session_id", session.session_id)
      .eq("record_type", "key")
      .eq("key_type", keyType)
      .in("key_id", ids);

    if (error) throw error;
  }

  const { error: updateError } = await db
    .from("jarvis_bot_session_state")
    .update({
      last_saved_at: savedAt,
      updated_at: savedAt
    })
    .eq("bot_id", botId)
    .eq("session_id", session.session_id);

  if (updateError) throw updateError;

  return {
    saved: encryptedRecords.length,
    deleted: deletions.length
  };
}

// ============================================================
// HEARTBEAT - PER BOT
// ============================================================

async function handleHeartbeat(
  db: WorkerDb,
  identity: GitHubIdentity,
  bot: VerifiedBot
) {
  const { data: renewed, error } = await db.rpc(
    "jarvis_renew_bot_worker_lease",
    {
      p_bot_uid: bot.uid,
      p_worker_id: identity.workerId,
      p_lease_seconds: LEASE_SECONDS
    }
  );

  if (error) throw error;
  if (renewed !== true) {
    throw new ApiError("Worker lease renewal failed", 409);
  }

  const { data: control, error: controlError } = await db
    .from("jarvis_bot_worker_control")
    .select("stop_requested,worker_status,lease_owner,active_run_id")
    .eq("bot_id", bot.id)
    .maybeSingle();

  if (controlError) throw controlError;
  if (
    !control ||
    control.lease_owner !== identity.workerId ||
    !["running", "stopping"].includes(control.worker_status)
  ) {
    throw new ApiError("Worker lease ownership changed", 409);
  }

  return {
    renewed: true,
    stop_requested: control.stop_requested === true
  };
}

// ============================================================
// SESSION STATUS - PER BOT
// ============================================================

async function updateSessionStatus(
  db: WorkerDb,
  botId: string,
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
    throw new ApiError("Invalid WhatsApp session status", 400);
  }

  const session = await getBotSession(db, botId);
  const now = new Date().toISOString();
  const update: Record<string, unknown> = {
    status: body.status,
    updated_at: now
  };

  if (body.status === "connected") {
    update.connected_at = now;
    if (body.account_jid !== undefined && body.account_jid !== null) {
      if (
        typeof body.account_jid !== "string" ||
        body.account_jid.length > 150
      ) {
        throw new ApiError("Invalid account identifier", 400);
      }
      update.account_jid = body.account_jid;
    }
  }

  if (body.status === "logged_out") update.account_jid = null;

  const { data, error } = await db
    .from("jarvis_bot_session_state")
    .update(update)
    .eq("bot_id", botId)
    .eq("session_id", session.session_id)
    .select("bot_id")
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    throw new ApiError("WhatsApp session state row was not found", 409);
  }

  if (body.status === "connected") {
    const { error: botError } = await db
      .from("jarvis_bot_instances")
      .update({
        status: "running",
        account_jid: typeof body.account_jid === "string"
          ? body.account_jid
          : null,
        updated_at: now
      })
      .eq("id", botId);
    if (botError) throw botError;
  }

  if (body.status === "logged_out") {
    const { error: botError } = await db
      .from("jarvis_bot_instances")
      .update({
        status: "pairing_pending",
        account_jid: null,
        updated_at: now
      })
      .eq("id", botId);
    if (botError) throw botError;
  }

  return { updated: true, status: body.status };
}

// ============================================================
// RELEASE WORKER
// ============================================================

async function releaseWorker(
  db: WorkerDb,
  run: VerifiedRun,
  identity: GitHubIdentity,
  bot: VerifiedBot,
  body: Record<string, unknown>
) {
  const finalStatus = body.final_status === "error" ? "error" : "idle";

  // The request-level verification RPC has already checked lease owner and
  // active run atomically, allowing an expired lease only for release.
  const { data: released, error } = await db.rpc(
    "jarvis_release_bot_worker_lease",
    {
      p_bot_uid: bot.uid,
      p_worker_id: identity.workerId,
      p_final_status: finalStatus
    }
  );

  if (error) throw error;
  if (released !== true) {
    throw new ApiError("Worker lease release failed", 409);
  }

  const now = new Date().toISOString();
  const { error: runError } = await db
    .from("jarvis_bot_worker_runs")
    .update({
      status: finalStatus === "error" ? "failed" : "completed",
      finished_at: now,
      error_message: finalStatus === "error"
        ? "Worker stopped after an error"
        : null
    })
    .eq("id", run.id)
    .eq("bot_id", bot.id)
    .eq("worker_instance_id", identity.workerId);

  if (runError) throw runError;

  return { released: true, final_status: finalStatus };
}

// ============================================================
// SAFE SETTINGS - PER BOT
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

async function getSafeSettings(db: WorkerDb, botId: string) {
  const { data, error } = await db
    .from("jarvis_bot_instance_settings")
    .select("setting_key,setting_value")
    .eq("bot_id", botId);

  if (error) throw error;
  return (data ?? []).filter((row) => SAFE_SETTING_KEYS.has(row.setting_key));
}

// ============================================================
// CINESUBZ API PROXY
// MOCHI_API_KEY remains inside Supabase Edge Function Secrets.
// ============================================================

const CINESUBZ_API_BASE = (
  Deno.env.get("MOCHI_API_BASE") ?? "https://mochi-apis.koyeb.app"
).replace(/\/+$/, "");
const CINESUBZ_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function getMochiApiKey(): string {
  const key = Deno.env.get("MOCHI_API_KEY")?.trim();
  if (!key) throw new ApiError("CineSubz API is not configured", 503);
  return key;
}

function validateCineSubzUrl(value: unknown, name = "url"): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 2048) {
    throw new ApiError("Invalid CineSubz URL", 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ApiError("Invalid CineSubz URL", 400);
  }

  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    !(host === "cinesubz.net" || host.endsWith(".cinesubz.net")) ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    throw new ApiError(`Untrusted CineSubz ${name}`, 400);
  }

  return parsed.toString();
}

async function cinesubzRequest(
  action: "cinesubz_search" | "cinesubz_info" | "cinesubz_download",
  body: Record<string, unknown>
): Promise<unknown> {
  const apiKey = getMochiApiKey();
  const endpoint = new URL(CINESUBZ_API_BASE);

  if (endpoint.protocol !== "https:") {
    throw new ApiError("CineSubz API endpoint must use HTTPS", 503);
  }

  let path: string;
  const params = new URLSearchParams();

  if (action === "cinesubz_search") {
    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (query.length < 1 || query.length > 150) {
      throw new ApiError("Search query must be 1-150 characters", 400);
    }
    path = "/api/movie/cinesubz/search";
    params.set("q", query);
    params.set("filter", "all");
  } else if (action === "cinesubz_info") {
    path = "/api/movie/cinesubz/info";
    params.set("url", validateCineSubzUrl(body.url, "movie URL"));
  } else {
    path = "/api/movie/cinesubz/download";
    // URLSearchParams performs the required URL encoding itself.
    params.set("url", validateCineSubzUrl(body.url, "quality URL"));
    params.set("type", "movie");
  }

  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + path;
  endpoint.search = params.toString();
  endpoint.searchParams.set("api_key", apiKey);

  let response: Response;
  try {
    response = await fetch(endpoint.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-store"
      },
      // Allow slower CineSubz download-link generation while staying below
      // the Main Bot's 120-second action deadline.
      signal: AbortSignal.timeout(action === "cinesubz_download" ? 110_000 : 25_000),
      cache: "no-store",
      redirect: "error"
    });
  } catch (error) {
    // Never log API keys, query strings, signed URLs, or response bodies.
    const reason = error instanceof Error ? error.name : "UnknownError";
    console.error("[CineSubz] upstream request failed", {
      action,
      reason,
      host: endpoint.host
    });
    throw new ApiError(
      reason === "TimeoutError"
        ? "CineSubz API request timed out"
        : "CineSubz API request failed",
      502
    );
  }

  if (!response.ok) {
    throw new ApiError(
      response.status === 404
        ? "CineSubz result was not found"
        : "CineSubz API returned an error",
      response.status >= 500 ? 502 : 400
    );
  }

  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > CINESUBZ_MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new ApiError("CineSubz response is too large", 502);
  }

  let raw: string;
  try {
    raw = await response.text();
  } catch {
    throw new ApiError("Could not read CineSubz response", 502);
  }

  if (
    new TextEncoder().encode(raw).byteLength >
    CINESUBZ_MAX_RESPONSE_BYTES
  ) {
    throw new ApiError("CineSubz response is too large", 502);
  }

  let result: unknown;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new ApiError("CineSubz returned invalid JSON", 502);
  }

  if (!isObject(result) || result.success !== true) {
    throw new ApiError("CineSubz did not return a successful result", 502);
  }

  if (
    action === "cinesubz_download" &&
    (!isObject(result.data) || result.data.success !== true)
  ) {
    throw new ApiError("CineSubz download link is unavailable", 502);
  }

  return result;
}

// ============================================================
// REQUEST BODY LIMITS
// ============================================================

async function readRequestBody(req: Request): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers.get("content-length");

  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader)) {
      throw new ApiError("Invalid Content-Length header", 400);
    }
    if (Number(contentLengthHeader) > MAX_REQUEST_BYTES) {
      throw new ApiError("Request body is too large", 413);
    }
  }

  if (!req.body) throw new ApiError("Request body is missing", 400);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;

      if (totalBytes > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new ApiError("Request body is too large", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError("Invalid JSON request body", 400);
  }

  if (!isObject(body)) throw new ApiError("Invalid request body", 400);
  return body;
}

// ============================================================
// MAIN REQUEST HANDLER
// ============================================================

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return failure("Method not allowed", 405);

  try {
    // Verify the caller before reading the request body.
    const identity = await verifyGitHubIdentity(req);
    const body = await readRequestBody(req);
    const action = requiredString(body.action, "action", 400) as ApiAction;
    const allowedActions: ApiAction[] = [
      "heartbeat",
      "release",
      "session_status",
      "auth_snapshot",
      "auth_write",
      "get_settings",
      "cinesubz_search",
      "cinesubz_info",
      "cinesubz_download",
      "create_movie_delivery_task",
      "claim_movie_delivery_task",
      "update_movie_delivery_task"
    ];

    if (!allowedActions.includes(action)) {
      throw new ApiError("Unknown worker action", 400);
    }

    // One database round trip validates the verified repository, Bot, exact
    // GitHub run, current lease owner, active run and lease expiry.
    const db = getSupabaseClient();
    const { data: verified, error: verificationError } = await db.rpc(
      "verify_jarvis_worker_request",
      {
        p_repository_id: identity.repositoryId,
        p_owner_id: identity.ownerId,
        p_repository: identity.repository,
        p_repository_owner: identity.repositoryOwner,
        p_ref: identity.ref,
        p_workflow_ref: identity.workflowRef,
        p_sha: identity.sha,
        p_run_id: identity.runId,
        p_run_attempt: identity.runAttempt,
        p_worker_id: identity.workerId,
        p_allow_expired_lease: action === "release"
      }
    );

    if (verificationError) throw verificationError;
    if (
      !isObject(verified) ||
      !isObject(verified.repo) ||
      !isObject(verified.bot) ||
      !isObject(verified.run)
    ) {
      throw new ApiError("Worker authorization was rejected", 403);
    }

    const repo = verified.repo as unknown as VerifiedRepository;
    const bot = verified.bot as unknown as VerifiedBot;
    const run = verified.run as unknown as VerifiedRun;

    if (action === "heartbeat") {
      return success(await handleHeartbeat(db, identity, bot));
    }

    if (action === "release") {
      return success(await releaseWorker(db, run, identity, bot, body));
    }

    if (action === "session_status") {
      return success(await updateSessionStatus(db, bot.id, body));
    }

    if (action === "auth_snapshot") {
      return success(await getAuthSnapshot(db, bot.id));
    }

    if (action === "auth_write") {
      return success(await writeAuthRecords(db, bot.id, body.records));
    }

    if (action === "get_settings") {
      return success(await getSafeSettings(db, bot.id));
    }

    if (
      action === "create_movie_delivery_task" ||
      action === "claim_movie_delivery_task" ||
      action === "update_movie_delivery_task"
    ) {
      return success(
        await handleMovieDeliveryAction(db, identity, bot, action, body)
      );
    }

    if (
      action === "cinesubz_search" ||
      action === "cinesubz_info" ||
      action === "cinesubz_download"
    ) {
      return success(await cinesubzRequest(action, body));
    }

    throw new ApiError("Unsupported worker action", 400);
  } catch (error) {
    if (error instanceof ApiError) {
      return failure(error.message, error.status);
    }

    if (
      error instanceof Error &&
      "status" in error &&
      typeof error.status === "number" &&
      Number.isInteger(error.status) &&
      error.status >= 400 &&
      error.status <= 599
    ) {
      return failure(error.message, error.status);
    }

    // Never log tokens, credentials, keys or decrypted Auth State.
    console.error(
      "main-worker-api internal error:",
      error instanceof Error ? error.message : "Unknown error"
    );

    return failure("Main Worker API request failed", 500);
  }
});
