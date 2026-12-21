import {
  createClient,
  type SupabaseClient
} from "npm:@supabase/supabase-js@2.57.4";

export type WorkerDb = SupabaseClient<any, "public">;

type DeliveryAction =
  | "create_movie_delivery_task"
  | "claim_movie_delivery_task"
  | "update_movie_delivery_task";

type WorkerIdentity = {
  workerId: string;
};

type BotRecord = {
  id: string;
  owner_user_id: string;
};

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string") fail(`Invalid ${name}`);
  const text = value.trim();
  if (!text || text.length > maxLength) fail(`Invalid ${name}`);
  return text;
}

function validateCineSubzUrl(value: unknown, label: string): string {
  const raw = requiredText(value, label, 2048);
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    return fail(`Invalid ${label}`);
  }

  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    !(host === "cinesubz.net" || host.endsWith(".cinesubz.net")) ||
    url.username ||
    url.password ||
    url.port
  ) {
    return fail(`Untrusted ${label}`);
  }

  return url.toString();
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isAllowedRecipient(value: string): boolean {
  return /^[0-9]{5,20}@(s\.whatsapp\.net|g\.us|lid)$/.test(value);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function handleMovieDeliveryAction(
  db: WorkerDb,
  identity: WorkerIdentity,
  bot: BotRecord,
  action: DeliveryAction,
  body: Record<string, unknown>
): Promise<unknown> {
  if (action === "create_movie_delivery_task") {
    const movieUrl = validateCineSubzUrl(body.movie_url, "movie URL");
    const qualityUrl = validateCineSubzUrl(body.quality_url, "quality URL");
    const recipientJid = requiredText(body.recipient_jid, "recipient JID", 150);
    const quality = requiredText(body.quality, "quality", 200);

    if (!isAllowedRecipient(recipientJid)) {
      fail("Unsupported WhatsApp recipient JID");
    }

    const movieReference = await sha256Hex(movieUrl);
    const { data, error } = await db
      .from("jarvis_movie_delivery_tasks")
      .insert({
        bot_id: bot.id,
        user_id: bot.owner_user_id,
        movie_reference: movieReference,
        recipient_jid: recipientJid,
        selected_qualities: [quality],
        details: {
          movie_url: movieUrl,
          quality_url: qualityUrl,
          quality
        },
        source_url: qualityUrl,
        status: "queued"
      })
      .select("task_id")
      .single();

    if (error) throw error;
    if (!data?.task_id) fail("Delivery task was not created", 500);

    return {
      task_id: data.task_id,
      worker_id: identity.workerId
    };
  }

  const taskId = requiredText(body.task_id, "task ID", 64);
  if (!isUuid(taskId)) fail("Invalid delivery task ID");

  if (action === "claim_movie_delivery_task") {
    const { data: before, error: readError } = await db
      .from("jarvis_movie_delivery_tasks")
      .select("task_id")
      .eq("task_id", taskId)
      .eq("bot_id", bot.id)
      .eq("status", "queued")
      .maybeSingle();

    if (readError) throw readError;
    if (!before) fail("Delivery task is not available to this Bot", 409);

    // Database RPC must perform an atomic queued -> processing transition.
    const { data: claimed, error: claimError } = await db.rpc(
      "claim_jarvis_movie_delivery_task",
      { p_task_id: taskId }
    );

    if (claimError) throw claimError;
    if (claimed !== true) fail("Delivery task was already claimed", 409);

    const now = new Date();
    const nowIso = now.toISOString();
    const leaseExpiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString();

    const { data: assigned, error: assignError } = await db
      .from("jarvis_movie_delivery_tasks")
      .update({
        worker_instance_id: identity.workerId,
        claimed_at: nowIso,
        lease_expires_at: leaseExpiresAt,
        started_at: nowIso,
        updated_at: nowIso
      })
      .eq("task_id", taskId)
      .eq("bot_id", bot.id)
      .eq("status", "processing")
      .select("task_id,recipient_jid,selected_qualities,source_url,details")
      .maybeSingle();

    if (assignError || !assigned) {
      const { error: recoveryError } = await db
        .from("jarvis_movie_delivery_tasks")
        .update({
          status: "failed",
          error_message: "Could not assign delivery task to its worker",
          lease_expires_at: null,
          completed_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .eq("task_id", taskId)
        .eq("bot_id", bot.id)
        .eq("status", "processing")
        .is("worker_instance_id", null);

      if (recoveryError) {
        console.error("Could not recover unassigned delivery task:", recoveryError);
      }
      if (assignError) throw assignError;
      fail("Could not bind delivery task to this worker", 409);
    }

    return {
      task_id: assigned.task_id,
      recipient_jid: assigned.recipient_jid,
      selected_qualities: assigned.selected_qualities,
      source_url: assigned.source_url,
      details: assigned.details
    };
  }

  const status = requiredText(body.status, "task status", 20);
  if (!["sending", "sent", "failed"].includes(status)) {
    fail("Invalid delivery task status");
  }

  const errorText = typeof body.error === "string"
    ? body.error.slice(0, 500)
    : null;

  const { data: task, error: taskError } = await db
    .from("jarvis_movie_delivery_tasks")
    .select("task_id")
    .eq("task_id", taskId)
    .eq("bot_id", bot.id)
    .eq("worker_instance_id", identity.workerId)
    .maybeSingle();

  if (taskError) throw taskError;
  if (!task) fail("Delivery task does not belong to this worker", 403);

  const { data: updated, error: updateError } = await db.rpc(
    "update_jarvis_movie_delivery_task",
    {
      p_task_id: taskId,
      p_worker_id: identity.workerId,
      p_status: status,
      p_error: errorText
    }
  );

  if (updateError) throw updateError;
  if (updated !== true) fail("Delivery task status update was rejected", 409);

  return { task_id: taskId, status };
}
