
import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

const ISSUER = "https://token.actions.githubusercontent.com";
const AUDIENCE = "jarvis-main-bot";

const jwks = createRemoteJWKSet(
  new URL("https://token.actions.githubusercontent.com/.well-known/jwks")
);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json"
};

const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: cors
  });

function required(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

function workerIdentity(repositoryId: number, runId: number, attempt: number) {
  return `gha-${repositoryId}-${runId}-${attempt}`;
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function encryptionKey(): Promise<CryptoKey> {
  const hex = Deno.env.get("JARVIS_SESSION_ENCRYPTION_KEY") ?? "";

  if (!/^[a-fA-F0-9]{64}$/.test(hex)) {
    throw new Error("Session encryption key is not configured");
  }

  const bytes = new Uint8Array(
    hex.match(/.{2}/g)!.map(v => parseInt(v, 16))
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

  const ciphertext = encrypted.slice(0, -16);
  const tag = encrypted.slice(-16);

  return {
    ciphertext: encodeBase64(ciphertext),
    iv: encodeBase64(iv),
    auth_tag: encodeBase64(tag)
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }

  if (req.method !== "POST") {
    return reply({ success: false, error: "Method not allowed" }, 405);
  }

  try {
    const bearer = req.headers.get("authorization") ?? "";
    const token = bearer.match(/^Bearer\s+(.+)$/i)?.[1];

    if (!token) {
      return reply({ success: false, error: "Missing OIDC token" }, 401);
    }

    const { payload } = await jwtVerify(token, jwks, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
      clockTolerance: 5
    });

    const repositoryId = Number(required(payload.repository_id, "repository_id"));
    const ownerId = Number(required(payload.repository_owner_id, "repository_owner_id"));
    const repository = required(payload.repository, "repository");
    const ref = required(payload.ref, "ref");
    const workflowRef = required(payload.workflow_ref, "workflow_ref");
    const eventName = required(payload.event_name, "event_name");
    const runId = Number(required(payload.run_id, "run_id"));
    const attempt = Number(required(payload.run_attempt, "run_attempt"));

    if (
      !Number.isSafeInteger(repositoryId) ||
      !Number.isSafeInteger(ownerId) ||
      !Number.isSafeInteger(runId) ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1
    ) {
      return reply({ success: false, error: "Invalid OIDC claims" }, 401);
    }

    if (!["workflow_dispatch", "schedule"].includes(eventName)) {
      return reply({ success: false, error: "Event not allowed" }, 403);
    }

    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!url || !serviceKey) {
      throw new Error("Supabase server credentials unavailable");
    }

    const db = createClient(url, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });

    const { data: repo, error: repoError } = await db
      .from("jarvis_worker_repositories")
      .select("*")
      .eq("github_repository_id", repositoryId)
      .eq("github_owner_id", ownerId)
      .eq("full_name", repository)
      .eq("worker_role", "main_bot")
      .eq("verification_status", "verified")
      .maybeSingle();

    if (repoError) throw repoError;
    if (!repo) {
      return reply({ success: false, error: "Repository not verified" }, 403);
    }

    const expectedRef = `refs/heads/${repo.default_branch}`;
    const expectedWorkflow =
      `${repo.full_name}/${repo.workflow_path}@${expectedRef}`;

    if (ref !== expectedRef || workflowRef !== expectedWorkflow) {
      return reply({ success: false, error: "Workflow identity mismatch" }, 403);
    }

    const workerId = workerIdentity(repositoryId, runId, attempt);

    const { data: control, error: controlError } = await db
      .from("jarvis_main_worker_control")
      .select("*")
      .eq("id", 1)
      .single();

    if (controlError) throw controlError;

    if (
      control.lease_owner !== workerId ||
      control.worker_status !== "running" ||
      !control.lease_expires_at ||
      new Date(control.lease_expires_at).getTime() <= Date.now()
    ) {
      return reply({ success: false, error: "Worker lease is not active" }, 409);
    }

    const body = await req.json();
    const action = required(body.action, "action");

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

    if (action === "release") {
      const finalStatus =
        body.final_status === "error" ? "error" : "idle";

      const { data, error } = await db.rpc(
        "jarvis_release_main_worker_lease",
        {
          p_worker_id: workerId,
          p_final_status: finalStatus
        }
      );

      if (error) throw error;
      if (data !== true) throw new Error("Lease release failed");

      await db.from("jarvis_worker_runs").update({
        status: finalStatus === "error" ? "failed" : "completed",
        finished_at: new Date().toISOString()
      }).eq("github_repository_id", repositoryId)
        .eq("github_run_id", runId)
        .eq("github_run_attempt", attempt);

      return reply({ success: true, data: { released: true } });
    }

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

      const rows: Array<Record<string, string>> = [];
      let offset = 0;

      while (true) {
        const { data, error } = await db
          .from("jarvis_auth_state")
          .select("record_type,key_type,key_id,ciphertext,iv,auth_tag")
          .eq("session_id", session.session_id)
          .range(offset, offset + 499);

        if (error) throw error;

        for (const row of data ?? []) {
          rows.push({
            record_type: row.record_type,
            key_type: row.key_type,
            key_id: row.key_id,
            value: await decryptRecord(row)
          });
        }

        if (!data || data.length < 500) break;
        offset += 500;
      }

      const creds = rows.find(
        row => row.record_type === "creds" &&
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

    if (action === "auth_write") {
      if (!Array.isArray(body.records) || body.records.length > 200) {
        throw new Error("Invalid auth record batch");
      }

      const sessionResult = await db
        .from("jarvis_session_state")
        .select("session_id")
        .eq("id", 1)
        .single();

      if (sessionResult.error) throw sessionResult.error;

      const sessionId = sessionResult.data.session_id;
      if (!sessionId) throw new Error("Session ID missing");

      for (const record of body.records) {
        if (
          !["creds", "key"].includes(record.record_type) ||
          typeof record.key_type !== "string" ||
          typeof record.key_id !== "string" ||
          record.key_type.length > 100 ||
          record.key_id.length > 500
        ) {
          throw new Error("Invalid auth record");
        }

        const query = db.from("jarvis_auth_state");

        if (record.value === null) {
          const { error } = await query.delete()
            .eq("session_id", sessionId)
            .eq("record_type", record.record_type)
            .eq("key_type", record.key_type)
            .eq("key_id", record.key_id);

          if (error) throw error;
          continue;
        }

        if (typeof record.value !== "string" || record.value.length > 1000000) {
          throw new Error("Invalid auth value");
        }

        const encrypted = await encryptRecord(record.value);

        const { error } = await db.from("jarvis_auth_state").upsert({
          session_id: sessionId,
          record_type: record.record_type,
          key_type: record.key_type,
          key_id: record.key_id,
          ...encrypted,
          updated_at: new Date().toISOString()
        }, {
          onConflict: "session_id,record_type,key_type,key_id"
        });

        if (error) throw error;
      }

      await db.from("jarvis_session_state").update({
        last_saved_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }).eq("id", 1).eq("session_id", sessionId);

      return reply({ success: true, data: { saved: body.records.length } });
    }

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

    return reply({
      success: false,
      error: "Worker API request failed"
    }, 401);
  }
});
