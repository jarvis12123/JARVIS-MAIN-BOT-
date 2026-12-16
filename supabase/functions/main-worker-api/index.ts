
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "jarvis-main-bot";
const MAX_AUTH_RECORDS = 20_000;
const PAGE_SIZE = 500;

const jwks = createRemoteJWKSet(
  new URL("https://token.actions.githubusercontent.com/.well-known/jwks")
);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json"
};

function reply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders
  });
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function safeInteger(value: unknown, name: string): number {
  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`Invalid ${name}`);
  }

  return number;
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function workerIdentity(repoId: number, runId: number, attempt: number) {
  return `gha-${repoId}-${runId}-${attempt}`;
}

async function encryptionKey(): Promise<CryptoKey> {
  const hex = Deno.env.get("JARVIS_SESSION_ENCRYPTION_KEY") ?? "";

  if (!/^[a-fA-F0-9]{64}$/.test(hex)) {
    throw new Error("Session encryption key is not configured");
  }

  const bytes = new Uint8Array(
    hex.match(/.{2}/g)!.map(part => parseInt(part, 16))
  );

  return crypto.subtle.importKey(
    "raw",
    bytes,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
}

async function decryptRecord(row: {
  ciphertext: string;
  iv: string;
  auth_tag: string;
}): Promise<string> {
  const key = await encryptionKey();
  const ciphertext = decodeBase64(row.ciphertext);
  const tag = decodeBase64(row.auth_tag);

  const combined = new Uint8Array(ciphertext.length + tag.length);
  combined.set(ciphertext);
  combined.set(tag, ciphertext.length);

  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: decodeBase64(row.iv),
      tagLength: 128
    },
    key,
    combined
  );

  return new TextDecoder().decode(plain);
}

async function encryptRecord(value: string) {
  const key = await encryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, tagLength: 128 },
      key,
      new TextEncoder().encode(value)
    )
  );

  return {
    ciphertext: encodeBase64(encrypted.slice(0, -16)),
    iv: encodeBase64(iv),
    auth_tag: encodeBase64(encrypted.slice(-16))
  };
}

type AuthWriteRecord = {
  record_type: "creds" | "key";
  key_type: string;
  key_id: string;
  value: string | null;
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return reply({ success: false, error: "Method not allowed" }, 405);
  }

  try {
    const authorization = req.headers.get("authorization") ?? "";
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];

    if (!token) {
      return reply({ success: false, error: "Missing OIDC token" }, 401);
    }

    const { payload } = await jwtVerify(token, jwks, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
      clockTolerance: 5
    });

    const repositoryId = safeInteger(payload.repository_id, "repository_id");
    const ownerId = safeInteger(payload.repository_owner_id, "repository_owner_id");
    const runId = safeInteger(payload.run_id, "run_id");
    const attempt = safeInteger(payload.run_attempt, "run_attempt");

    const repository = requiredString(payload.repository, "repository");
    const ref = requiredString(payload.ref, "ref");
    const workflowRef = requiredString(payload.workflow_ref, "workflow_ref");
    const sha = requiredString(payload.sha, "sha");
    const eventName = requiredString(payload.event_name, "event_name");

    if (!/^[a-fA-F0-9]{40}$/.test(sha)) {
      return reply({ success: false, error: "Invalid commit SHA" }, 401);
    }

    if (!["workflow_dispatch", "schedule"].includes(eventName)) {
      return reply({ success: false, error: "Event not allowed" }, 403);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serverKey =
      Deno.env.get("SUPABASE_SECRET_KEY") ??
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !serverKey) {
      throw new Error("Supabase server credentials unavailable");
    }

    const db = createClient(supabaseUrl, serverKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });

    // Verify exact repository identity on every request.
    const { data: repo, error: repoError } = await db
      .from("jarvis_worker_repositories")
      .select(
        "github_repository_id,github_owner_id,full_name,worker_role,default_branch,workflow_path,verification_status"
      )
      .eq("github_repository_id", repositoryId)
      .eq("github_owner_id", ownerId)
      .eq("full_name", repository)
      .eq("worker_role", "main_bot")
      .eq("verification_status", "verified")
      .maybeSingle();

    if (repoError) throw repoError;

    if (!repo) {
      return reply({ success: false, error: "Repository is not verified" }, 403);
    }

    const expectedRef = `refs/heads/${repo.default_branch}`;
    const expectedWorkflow =
      `${repo.full_name}/${repo.workflow_path}@${expectedRef}`;

    if (ref !== expectedRef || workflowRef !== expectedWorkflow) {
      return reply({ success: false, error: "Workflow identity mismatch" }, 403);
    }

    const workerId = workerIdentity(repositoryId, runId, attempt);

    // Match the OIDC token to the exact database run.
    const { data: run, error: runError } = await db
      .from("jarvis_worker_runs")
      .select(
        "id,github_repository_id,github_run_id,github_run_attempt,commit_sha,branch_name,workflow_path,status,worker_instance_id"
      )
      .eq("github_repository_id", repositoryId)
      .eq("github_run_id", runId)
      .eq("github_run_attempt", attempt)
      .maybeSingle();

    if (runError) throw runError;

    if (
      !run ||
      run.commit_sha !== sha ||
      run.branch_name !== repo.default_branch ||
      run.workflow_path !== repo.workflow_path ||
      run.worker_instance_id !== workerId ||
      !["authorized", "running"].includes(run.status)
    ) {
      return reply({ success: false, error: "GitHub run identity mismatch" }, 403);
    }

    const body = await req.json();
    const action = requiredString(body.action, "action");

    const { data: control, error: controlError } = await db
      .from("jarvis_main_worker_control")
      .select(
        "worker_status,lease_owner,active_run_id,lease_expires_at"
      )
      .eq("id", 1)
      .single();

    if (controlError) throw controlError;

    if (
      control.lease_owner !== workerId ||
      control.active_run_id !== run.id ||
      !["running", "stopping"].includes(control.worker_status)
    ) {
      return reply({ success: false, error: "Worker lease ownership mismatch" }, 409);
    }

    const leaseExpired =
      !control.lease_expires_at ||
      new Date(control.lease_expires_at).getTime() <= Date.now();

    // Release is allowed for the matching lease owner even if its lease expired.
    if (action !== "release" && leaseExpired) {
      return reply({ success: false, error: "Worker lease expired" }, 409);
    }

    // Mark this exact run as running.
    if (run.status === "authorized" && action !== "release") {
      const { error } = await db
        .from("jarvis_worker_runs")
        .update({ status: "running", started_at: new Date().toISOString() })
        .eq("id", run.id)
        .eq("status", "authorized");

      if (error) throw error;
    }

    // HEARTBEAT
    if (action === "heartbeat") {
      const { data, error } = await db.rpc(
        "jarvis_renew_main_worker_lease",
        {
          p_worker_id: workerId,
          p_lease_seconds: 180
        }
      );

      if (error) throw error;
      if (data !== true) throw new Error("Lease renewal failed");

      return reply({ success: true, data: { renewed: true } });
    }

    // RELEASE
    if (action === "release") {
      const finalStatus = body.final_status === "error" ? "error" : "idle";

      const { data, error } = await db.rpc(
        "jarvis_release_main_worker_lease",
        {
          p_worker_id: workerId,
          p_final_status: finalStatus
        }
      );

      if (error) throw error;
      if (data !== true) throw new Error("Lease release failed");

      const { error: runUpdateError } = await db
        .from("jarvis_worker_runs")
        .update({
          status: finalStatus === "error" ? "failed" : "completed",
          finished_at: new Date().toISOString()
        })
        .eq("id", run.id);

      if (runUpdateError) throw runUpdateError;

      return reply({ success: true, data: { released: true } });
    }

    // WHATSAPP SESSION STATUS
    if (action === "session_status") {
      const allowed = [
        "connecting",
        "connected",
        "disconnected",
        "logged_out",
        "error"
      ];

      if (!allowed.includes(body.status)) {
        throw new Error("Invalid session status");
      }

      const update: Record<string, unknown> = {
        status: body.status,
        updated_at: new Date().toISOString()
      };

      if (body.status === "connected") {
        update.connected_at = new Date().toISOString();
        update.account_jid =
          typeof body.account_jid === "string"
            ? body.account_jid.slice(0, 150)
            : null;
      }

      if (body.status === "logged_out") {
        update.account_jid = null;
      }

      const { error } = await db
        .from("jarvis_session_state")
        .update(update)
        .eq("id", 1);

      if (error) throw error;

      return reply({ success: true, data: { updated: true } });
    }

    // AUTH SNAPSHOT
    if (action === "auth_snapshot") {
      const { data: session, error: sessionError } = await db
        .from("jarvis_session_state")
        .select("session_id,status")
        .eq("id", 1)
        .single();

      if (sessionError) throw sessionError;

      if (!session.session_id || session.status === "logged_out") {
        throw new Error("WhatsApp session is not available");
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
          .select("record_type,key_type,key_id,ciphertext,iv,auth_tag")
          .eq("session_id", session.session_id)
          .order("record_type", { ascending: true })
          .order("key_type", { ascending: true })
          .order("key_id", { ascending: true })
          .range(offset, offset + PAGE_SIZE - 1);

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
            throw new Error("Auth record limit exceeded");
          }
        }

        if (page.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }

      const creds = rows.find(row =>
        row.record_type === "creds" &&
        row.key_type === "creds" &&
        row.key_id === "main"
      );

      if (!creds) throw new Error("WhatsApp credentials not found");

      return reply({
        success: true,
        data: {
          session_id: session.session_id,
          creds: creds.value,
          keys: rows
            .filter(row => row.record_type === "key")
            .map(row => ({
              key_type: row.key_type,
              key_id: row.key_id,
              value: row.value
            }))
        }
      });
    }

    // AUTH WRITE
    if (action === "auth_write") {
      if (
        !Array.isArray(body.records) ||
        body.records.length < 1 ||
        body.records.length > 100
      ) {
        throw new Error("Invalid auth record batch");
      }

      const records = body.records as AuthWriteRecord[];

      const { data: session, error: sessionError } = await db
        .from("jarvis_session_state")
        .select("session_id")
        .eq("id", 1)
        .single();

      if (sessionError) throw sessionError;
      if (!session.session_id) throw new Error("Session ID missing");

      const upserts: Array<Record<string, unknown>> = [];
      const deletions: AuthWriteRecord[] = [];

      for (const record of records) {
        if (
          !record ||
          !["creds", "key"].includes(record.record_type) ||
          typeof record.key_type !== "string" ||
          typeof record.key_id !== "string" ||
          record.key_type.length < 1 ||
          record.key_type.length > 100 ||
          record.key_id.length < 1 ||
          record.key_id.length > 500
        ) {
          throw new Error("Invalid auth record metadata");
        }

        if (
          record.record_type === "creds" &&
          (record.key_type !== "creds" || record.key_id !== "main")
        ) {
          throw new Error("Invalid credentials record identifier");
        }

        // Credentials may be updated, but never deleted through this API.
        if (record.record_type === "creds" && record.value === null) {
          throw new Error("Credentials deletion is forbidden");
        }

        if (record.value === null) {
          deletions.push(record);
          continue;
        }

        if (
          typeof record.value !== "string" ||
          record.value.length > 1_000_000
        ) {
          throw new Error("Invalid auth record value");
        }

        const encrypted = await encryptRecord(record.value);

        upserts.push({
          session_id: session.session_id,
          record_type: record.record_type,
          key_type: record.key_type,
          key_id: record.key_id,
          ...encrypted,
          updated_at: new Date().toISOString()
        });
      }

      if (upserts.length > 0) {
        const { error } = await db
          .from("jarvis_auth_state")
          .upsert(upserts, {
            onConflict: "session_id,record_type,key_type,key_id"
          });

        if (error) throw error;
      }

      for (const record of deletions) {
        const { error } = await db
          .from("jarvis_auth_state")
          .delete()
          .eq("session_id", session.session_id)
          .eq("record_type", "key")
          .eq("key_type", record.key_type)
          .eq("key_id", record.key_id);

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
        .eq("session_id", session.session_id);

      if (updateError) throw updateError;

      return reply({
        success: true,
        data: {
          saved: upserts.length,
          deleted: deletions.length
        }
      });
    }

    // BOT SETTINGS
    if (action === "get_settings") {
      const { data, error } = await db
        .from("jarvis_bot_settings")
        .select("setting_key,setting_value");

      if (error) throw error;

      return reply({
        success: true,
        data: data ?? []
      });
    }

    return reply({ success: false, error: "Unknown action" }, 400);
  } catch (error) {
    console.error(
      "main-worker-api error:",
      error instanceof Error ? error.message : "unknown"
    );

    return reply(
      { success: false, error: "Worker API request failed" },
      500
    );
  }
});
