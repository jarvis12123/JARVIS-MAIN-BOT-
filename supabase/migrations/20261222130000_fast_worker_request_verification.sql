-- Consolidate repository, Bot, GitHub run and worker lease verification
-- into one service-role-only database round trip per Main Worker API request.
-- The checks remain live on every request; no authorization cache is introduced.

create or replace function public.verify_jarvis_worker_request(
  p_repository_id bigint,
  p_owner_id bigint,
  p_repository text,
  p_repository_owner text,
  p_ref text,
  p_workflow_ref text,
  p_sha text,
  p_run_id bigint,
  p_run_attempt integer,
  p_worker_id text,
  p_allow_expired_lease boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_repo jsonb;
  v_bot jsonb;
  v_run jsonb;
begin
  if p_repository_id is null
    or p_owner_id is null
    or p_run_id is null
    or p_run_attempt is null
    or p_repository is null
    or p_repository_owner is null
    or p_ref is null
    or p_workflow_ref is null
    or p_sha is null
    or p_worker_id is null
  then
    return null;
  end if;

  select to_jsonb(r), to_jsonb(b), to_jsonb(w)
    into v_repo, v_bot, v_run
  from public.jarvis_bot_github_repository_ids a
  join public.jarvis_bot_github_repositories r
    on r.id = a.repository_record_id
   and r.bot_id = a.bot_id
  join public.jarvis_bot_instances b
    on b.id = r.bot_id
   and b.owner_user_id = r.owner_user_id
  join public.jarvis_bot_worker_runs w
    on w.bot_id = b.id
   and w.github_repository_id = p_repository_id
   and w.github_run_id = p_run_id
   and w.github_run_attempt = p_run_attempt
  join public.jarvis_bot_worker_control c
    on c.bot_id = b.id
   and c.active_run_id = w.id
   and c.lease_owner = p_worker_id
   and c.worker_status in ('running', 'stopping')
  where a.github_repository_id = p_repository_id
    and a.github_owner_id = p_owner_id
    and a.full_name = p_repository
    and a.is_active = true
    and r.github_repository_id = p_repository_id
    and r.github_owner_id = p_owner_id
    and r.full_name = p_repository
    and r.verification_status = 'verified'
    and lower(r.owner) = lower(p_repository_owner)
    and r.repository_name = split_part(p_repository, '/', 2)
    and p_ref = 'refs/heads/' || r.default_branch
    and p_workflow_ref = r.full_name || '/' || r.workflow_path
      || '@refs/heads/' || r.default_branch
    and r.default_branch is not null
    and r.workflow_path is not null
    and b.status not in ('stopped', 'error')
    and w.commit_sha = p_sha
    and w.branch_name = r.default_branch
    and w.workflow_path = r.workflow_path
    and w.worker_instance_id = p_worker_id
    and w.status in ('authorized', 'running')
    and (
      p_allow_expired_lease = true
      or c.lease_expires_at > now()
    );

  if v_repo is null or v_bot is null or v_run is null then
    return null;
  end if;

  return jsonb_build_object(
    'repo', v_repo,
    'bot', v_bot,
    'run', v_run
  );
end;
$function$;

revoke all on function public.verify_jarvis_worker_request(
  bigint, bigint, text, text, text, text, text, bigint, integer, text, boolean
) from public;

revoke all on function public.verify_jarvis_worker_request(
  bigint, bigint, text, text, text, text, text, bigint, integer, text, boolean
) from anon, authenticated;

grant execute on function public.verify_jarvis_worker_request(
  bigint, bigint, text, text, text, text, text, bigint, integer, text, boolean
) to service_role;
