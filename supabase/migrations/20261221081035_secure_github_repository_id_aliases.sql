-- Keep GitHub repository ID aliases inaccessible to client roles.
-- The Main Worker API uses the Supabase service role and retains server access.
ALTER TABLE public.jarvis_bot_github_repository_ids
  ENABLE ROW LEVEL SECURITY;
