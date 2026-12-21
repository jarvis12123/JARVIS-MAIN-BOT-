
-- Atomically claim and assign a CineSubz delivery task.
--
-- A queued task can be claimed when it is due.
-- An expired processing task can be reclaimed.
-- Sending tasks are never automatically reclaimed.
--
-- Every successful claim consumes one attempt.
-- max_attempts and next_retry_at are respected.
-- Exhausted eligible tasks are marked failed.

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

  -- Atomically claim, assign worker and consume attempt.
  update public.jarvis_movie_delivery_tasks as task

     set status = 'processing',
         worker_instance_id = p_worker_id,
         claimed_at = now(),
         lease_expires_at = now() + interval '5 minutes',
         started_at = coalesce(task.started_at, now()),
         attempt_count = coalesce(task.attempt_count, 0) + 1,
         next_retry_at = null,
         error_message = null,
         completed_at = null,
         updated_at = now()

   where task.task_id = p_task_id
     and task.bot_id = p_bot_id

     and coalesce(task.attempt_count, 0)
         < coalesce(task.max_attempts, 3)

     and (
       task.next_retry_at is null
       or task.next_retry_at <= now()
     )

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

  if v_task is not null then
    return v_task;
  end if;

  -- Mark an eligible task failed when its retry limit is exhausted.
  update public.jarvis_movie_delivery_tasks as task

     set status = 'failed',
         error_message = 'Maximum delivery attempts reached',
         completed_at = now(),
         lease_expires_at = null,
         updated_at = now()

   where task.task_id = p_task_id
     and task.bot_id = p_bot_id

     and coalesce(task.attempt_count, 0)
         >= coalesce(task.max_attempts, 3)

     and (
       task.next_retry_at is null
       or task.next_retry_at <= now()
     )

     and (
       task.status = 'queued'

       or (
         task.status = 'processing'
         and task.lease_expires_at is not null
         and task.lease_expires_at <= now()
       )
     );

  return null;

end;
$function$;


-- Restrict execution permissions.
revoke all on function
  public.claim_jarvis_movie_delivery_task_atomic(uuid, uuid, text)
  from public, anon, authenticated;

grant execute on function
  public.claim_jarvis_movie_delivery_task_atomic(uuid, uuid, text)
  to service_role;


comment on function
  public.claim_jarvis_movie_delivery_task_atomic(uuid, uuid, text)

  is 'Atomically claims and assigns a CineSubz delivery task, consumes one attempt, respects retry limits and never automatically reclaims sending tasks.';
