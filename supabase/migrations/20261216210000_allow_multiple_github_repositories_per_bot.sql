BEGIN;

ALTER TABLE public.jarvis_bot_github_repositories
DROP CONSTRAINT IF EXISTS jarvis_bot_github_repositories_bot_id_key;

COMMIT;
