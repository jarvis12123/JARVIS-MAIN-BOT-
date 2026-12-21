-- Atomically claim and assign a CineSubz delivery task.
--
-- A queued task is claimed once. A processing task may be reclaimed only
-- after its lease expires (safe because the worker has not entered "sending").
-- "sending" tasks are intentionally excluded: their WhatsApp outcome may be
-- uncertain, so automatic retry could send duplicate files.
--
-- The existing legacy claim RPC is left in place for compatibility with an
-- already-running Main Worker. The updated Edge Function uses this new RPC.

create or replace function public.claim_jarvis_movie_delivery_task_atomic(
  p_task_id uuid,
  p_bot_id uuid,
  p_worker_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_task jsonb;
begin
  if p_task_id is null or p_bot_id is null then
    raise exception 'Task and Bot identifiers are required';
  end if;

  if p_worker_id is null
     or length(btrim(p_worker_id)) < 1
     or length(p_worker_id) > 200 then
    raise exception 'Invalid worker identifier';
  end if;

  update public.jarvis_movie_delivery_tasks as task
     set status = 'processing',
         worker_instance_id = p_worker_id,
         claimed_at = now(),
         lease_expires_at = now() + interval '5 minutes',
         started_at = coalesce(task.started_at, now()),
         error_message = null,
         updated_at = now()
   where task.task_id = p_task_id
     and task.bot_id = p_bot_id
     and (
       task.status = 'queued'
       or (
         task.status = 'processing'
         and task.lease_expires_at is not null
         and task.lease_expires_at <= now()
       )
     )
  returning jsonb_build_object(
    'task_id', task.task_id,
    'recipient_jid', task.recipient_jid,
    'selected_qualities', task.selected_qualities,
    'source_url', task.source_url,
    'details', task.details
  )
  into v_task;

  -- No matching row means another worker won the claim, the task belongs
  -- to another Bot, or the task is not in a reclaimable state.
  return v_task;
end;
$function$;

revoke all on function public.claim_jarvis_movie_delivery_task_atomic(uuid, uuid, text)
  from public, anon, authenticated;

grant execute on function public.claim_jarvis_movie_delivery_task_atomic(uuid, uuid, text)
  to service_role;

comment on function public.claim_jarvis_movie_delivery_task_atomic(uuid, uuid, text)
  is 'Atomically claims a queued or expired-processing delivery task and binds it to the verified Bot worker. Sending tasks are never auto-reclaimed.';
