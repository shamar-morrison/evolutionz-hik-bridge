-- ─── access_control_jobs ──────────────────────────────────────────────────────
-- Run this in your Supabase SQL editor to create the jobs queue table. It is safe to run again.

create table if not exists public.access_control_jobs (
  id          uuid        primary key default gen_random_uuid(),
  type        text        not null,
  -- Job types:
  --   'unlock_door'  - payload: { doorNo? }
  --   'add_user'     - payload: { employeeNo, name, beginTime, endTime }
  --   'delete_user'  - payload: { employeeNo }
  --   'get_user'     - payload: { employeeNo }
  --   'add_card'     - payload: { employeeNo, cardNo }
  --   'revoke_card'  - payload: { employeeNo, cardNo }
  --   'get_card'     - payload: { cardNo } or { employeeNo }
  --   'list_available_cards' - payload: {}
  --   'list_available_slots' - payload: {}
  --   'reset_slot'   - payload: { employeeNo, placeholderName }

  payload     jsonb       not null default '{}',
  status      text        not null default 'pending',
  -- Status values: 'pending' | 'processing' | 'done' | 'failed'

  result      jsonb,
  error       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Index so the bridge can quickly find pending jobs
create index if not exists idx_acj_status
  on public.access_control_jobs (status, created_at);

-- Enable Realtime on this table (bridge uses Supabase Realtime to detect new jobs)
do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'access_control_jobs'
  ) then
    alter publication supabase_realtime add table public.access_control_jobs;
  end if;
end $$;

-- ─── Row Level Security ────────────────────────────────────────────────────────
-- The bridge uses the service role key (bypasses RLS).
-- The PWA's server also uses the service role key, so no other role may create jobs: anyone can read
-- the anon key from the browser and could otherwise unlock the door.

alter table public.access_control_jobs enable row level security;

drop policy if exists "Anyone can create jobs" on public.access_control_jobs;
revoke insert on public.access_control_jobs from anon, authenticated;

-- Only service role can read/update jobs (the bridge)
drop policy if exists "Service role can manage jobs" on public.access_control_jobs;
create policy "Service role can manage jobs"
  on public.access_control_jobs
  for all
  to service_role
  using (true);
