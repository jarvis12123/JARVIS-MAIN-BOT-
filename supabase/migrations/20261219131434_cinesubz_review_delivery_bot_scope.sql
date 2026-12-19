alter table public.jarvis_movie_delivery_tasks
  add column if not exists bot_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'jarvis_movie_delivery_tasks_bot_id_fkey'
      and conrelid = 'public.jarvis_movie_delivery_tasks'::regclass
  ) then
    alter table public.jarvis_movie_delivery_tasks
      add constraint jarvis_movie_delivery_tasks_bot_id_fkey
      foreign key (bot_id)
      references public.jarvis_bot_instances(id)
      on delete cascade;
  end if;
end
$$;

-- The delivery queue was empty when this migration was applied.
alter table public.jarvis_movie_delivery_tasks
  alter column bot_id set not null;

create index if not exists jarvis_movie_delivery_tasks_bot_status_created_idx
  on public.jarvis_movie_delivery_tasks (bot_id, status, created_at);

comment on column public.jarvis_movie_delivery_tasks.bot_id is
  'Bot instance that owns this review-file delivery task; prevents cross-Bot queue claims.';
