-- ClipKit Supabase pilot schema
-- Run this file in the Supabase SQL editor for the clipkit-pilot project.
-- Region choice is made when the Supabase project is created (Singapore).

create extension if not exists pgcrypto;

create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 80),
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'viewer' check (role in ('owner','admin','editor','viewer')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create or replace function public.is_workspace_member(target_workspace uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = target_workspace and user_id = auth.uid()
  );
$$;

create or replace function public.can_edit_workspace(target_workspace uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = target_workspace
      and user_id = auth.uid()
      and role in ('owner','admin','editor')
  );
$$;

create or replace function public.bootstrap_clipkit_workspace(workspace_name text default 'ClipKit')
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  existing_id uuid;
  created_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  select workspace_id into existing_id
  from public.workspace_members
  where user_id = auth.uid()
  order by created_at
  limit 1;

  if existing_id is not null then
    return existing_id;
  end if;

  insert into public.workspaces (name, created_by)
  values (coalesce(nullif(trim(workspace_name), ''), 'ClipKit'), auth.uid())
  returning id into created_id;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (created_id, auth.uid(), 'owner');

  return created_id;
end;
$$;

create table if not exists public.projects (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  client_name text not null default '',
  settings jsonb not null default '{}'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  record_version integer not null default 1 check (record_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, id)
);

create table if not exists public.platforms (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  db_code text not null default '',
  file_code text not null default '',
  aliases jsonb not null default '[]'::jsonb,
  builtin boolean not null default false,
  active boolean not null default true,
  payload jsonb not null default '{}'::jsonb,
  record_version integer not null default 1 check (record_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, id)
);

create table if not exists public.publications (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id text not null,
  name text not null,
  normalized_name text not null,
  source text not null default 'custom',
  payload jsonb not null default '{}'::jsonb,
  record_version integer not null default 1 check (record_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, id)
);

create unique index if not exists publications_workspace_normalized_name_live
  on public.publications (workspace_id, normalized_name)
  where deleted_at is null;

create table if not exists public.publication_rates (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id text not null,
  publication_id text not null,
  platform_id text not null,
  pr_value bigint not null check (pr_value >= 0),
  currency text not null default 'THB' check (currency = 'THB'),
  payload jsonb not null default '{}'::jsonb,
  record_version integer not null default 1 check (record_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, publication_id)
    references public.publications(workspace_id, id) on delete restrict,
  foreign key (workspace_id, platform_id)
    references public.platforms(workspace_id, id) on delete restrict
);

create unique index if not exists publication_rates_scope_live
  on public.publication_rates (workspace_id, publication_id, platform_id)
  where deleted_at is null;

create table if not exists public.news_entries (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id text not null,
  project_id text not null,
  publication_id text not null,
  publication_name_snapshot text not null default '',
  platform_id text not null,
  published_date date not null,
  url_original text not null default '',
  url_canonical text not null default '',
  url_display text not null default '',
  url_fingerprint text not null default '',
  platform_content_id text not null default '',
  pr_value_snapshot bigint,
  pr_source text not null default 'user',
  workflow_status text not null default 'draft'
    check (workflow_status in ('draft','captured','ready','completed')),
  local_file_manifest jsonb not null default '{}'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  record_version integer not null default 1 check (record_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (workspace_id, id),
  foreign key (workspace_id, project_id)
    references public.projects(workspace_id, id) on delete restrict,
  foreign key (workspace_id, publication_id)
    references public.publications(workspace_id, id) on delete restrict,
  foreign key (workspace_id, platform_id)
    references public.platforms(workspace_id, id) on delete restrict
);

create index if not exists news_entries_project_date
  on public.news_entries (workspace_id, project_id, published_date desc);
create index if not exists news_entries_url_fingerprint
  on public.news_entries (workspace_id, project_id, url_fingerprint)
  where url_fingerprint <> '' and deleted_at is null;
create index if not exists news_entries_platform_content
  on public.news_entries (workspace_id, project_id, platform_content_id)
  where platform_content_id <> '' and deleted_at is null;

create table if not exists public.audit_events (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  id text not null,
  entity_type text not null,
  entity_id text,
  action text not null,
  source text not null default '',
  before_value jsonb,
  after_value jsonb,
  revision integer,
  created_at timestamptz not null default now(),
  primary key (workspace_id, id)
);

create index if not exists audit_events_created_at
  on public.audit_events (workspace_id, created_at desc);

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.projects enable row level security;
alter table public.platforms enable row level security;
alter table public.publications enable row level security;
alter table public.publication_rates enable row level security;
alter table public.news_entries enable row level security;
alter table public.audit_events enable row level security;

drop policy if exists workspaces_read on public.workspaces;
create policy workspaces_read on public.workspaces for select
  using (public.is_workspace_member(id));
drop policy if exists workspaces_update on public.workspaces;
create policy workspaces_update on public.workspaces for update
  using (public.can_edit_workspace(id)) with check (public.can_edit_workspace(id));

drop policy if exists members_read on public.workspace_members;
create policy members_read on public.workspace_members for select
  using (public.is_workspace_member(workspace_id));

do $$
declare
  table_name text;
begin
  foreach table_name in array array['projects','platforms','publications','publication_rates','news_entries','audit_events']
  loop
    execute format('drop policy if exists %I on public.%I', table_name || '_read', table_name);
    execute format(
      'create policy %I on public.%I for select using (public.is_workspace_member(workspace_id))',
      table_name || '_read', table_name
    );
    execute format('drop policy if exists %I on public.%I', table_name || '_insert', table_name);
    execute format(
      'create policy %I on public.%I for insert with check (public.can_edit_workspace(workspace_id))',
      table_name || '_insert', table_name
    );
    execute format('drop policy if exists %I on public.%I', table_name || '_update', table_name);
    if table_name <> 'audit_events' then
      execute format(
        'create policy %I on public.%I for update using (public.can_edit_workspace(workspace_id)) with check (public.can_edit_workspace(workspace_id))',
        table_name || '_update', table_name
      );
    end if;
  end loop;
end $$;

revoke all on table public.workspaces, public.workspace_members,
  public.projects, public.platforms, public.publications,
  public.publication_rates, public.news_entries, public.audit_events
from anon;

grant select, update on table public.workspaces to authenticated;
grant select on table public.workspace_members to authenticated;
grant select, insert, update on table public.projects, public.platforms,
  public.publications, public.publication_rates, public.news_entries
to authenticated;
grant select, insert on table public.audit_events to authenticated;

revoke all on function public.bootstrap_clipkit_workspace(text) from public;
grant execute on function public.bootstrap_clipkit_workspace(text) to authenticated;
grant execute on function public.is_workspace_member(uuid) to authenticated;
grant execute on function public.can_edit_workspace(uuid) to authenticated;

-- Intentional: no DELETE policies. Pilot deletion is soft-delete only.
-- Intentional: audit_events has no UPDATE policy or grant. Audit history is append-only.
