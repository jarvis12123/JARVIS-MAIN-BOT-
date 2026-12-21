
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";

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

function requiredText(
  value: unknown,
  name: string,
  maxLength: number
): string {
  if (typeof value !== "string") {
    fail(`Invalid ${name}`);
  }

  const text = value.trim();

  if (!text || text.length > maxLength) {
    fail(`Invalid ${name}`);
  }

  return text;
}

function validateCineSubzUrl(
  value: unknown,
  label: string
): string {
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
    .map(byte => byte.toString(16).padStart(2, "0"))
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
    const movieUrl = validateCineSubzUrl(
      body.movie_url,
      "movie URL"
    );

    const qualityUrl = validateCineSubzUrl(
      body.quality_url,
      "quality URL"
    );

    const recipientJid = requiredText(
      body.recipient_jid,
      "recipient JID",
      150
    );

    const quality = requiredText(
      body.quality,
      "quality",
      200
    );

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

    if (!data?.task_id) {
      fail("Delivery task was not created", 500);
    }

    return {
      task_id: data.task_id,
      worker_id: identity.workerId
    };
  }

  const taskId = requiredText(
    body.task_id,
    "task ID",
    64
  );

  if (!isUuid(taskId)) {
    fail("Invalid delivery task ID");
  }

  // Atomic task claim and worker assignment.
  if (action === "claim_movie_delivery_task") {
    const { data: claimed, error: claimError } = await db.rpc(
      "claim_jarvis_movie_delivery_task_atomic",
      {
        p_task_id: taskId,
        p_bot_id: bot.id,
        p_worker_id: identity.workerId
      }
    );

    if (claimError) {
      throw claimError;
    }

    if (
      !claimed ||
      typeof claimed !== "object" ||
      Array.isArray(claimed)
    ) {
      fail(
        "Delivery task is unavailable, not due, or already claimed",
        409
      );
    }

    const task = claimed as Record<string, unknown>;

    if (task.task_id !== taskId) {
      fail(
        "Atomic delivery task claim returned an invalid task",
        500
      );
    }

    return {
      task_id: task.task_id,
      recipient_jid: task.recipient_jid,
      selected_qualities: task.selected_qualities,
      source_url: task.source_url,
      details: task.details
    };
  }

  const status = requiredText(
    body.status,
    "task status",
    20
  );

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

  if (taskError) {
    throw taskError;
  }

  if (!task) {
    fail("Delivery task does not belong to this worker", 403);
  }

  const { data: updated, error: updateError } = await db.rpc(
    "update_jarvis_movie_delivery_task",
    {
      p_task_id: taskId,
      p_worker_id: identity.workerId,
      p_status: status,
      p_error: errorText
    }
  );

  if (updateError) {
    throw updateError;
  }

  if (updated !== true) {
    fail("Delivery task status update was rejected", 409);
  }

  return {
    task_id: taskId,
    status
  };
}
