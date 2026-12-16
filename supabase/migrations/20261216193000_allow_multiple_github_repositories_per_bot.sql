
-- Allow one Bot instance to own multiple verified GitHub repositories.
-- Keep the existing (bot_id, github_repository_id) unique index.
-- Do not cascade or remove any foreign-key relationships.

begin;

alter table public.jarvis_bot_github_repositories
  drop constraint if exists
  jarvis_bot_github_repositories_bot_id_key;

create unique index if not exists
  jarvis_bot_github_repositories_bot_repo_uidx
on public.jarvis_bot_github_repositories
  (bot_id, github_repository_id);

commit;
