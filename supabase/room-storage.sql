create table public.game_documents (
  path text primary key,
  value jsonb not null,
  revision uuid not null default gen_random_uuid(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);
alter table public.game_documents enable row level security;
revoke all on public.game_documents from public, anon, authenticated;
grant select, insert, update, delete on public.game_documents to service_role;