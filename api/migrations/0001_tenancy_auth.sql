-- Tenancy, users, sessions and audit log, with forced row-level security.
--
-- Every request and worker sets three transaction-local settings through
-- withScope() (src/db/scope.ts):
--   daloy.scope      'system' | 'staff' | 'client'   (missing → 'none')
--   daloy.user_id    the signed-in user, if any
--   daloy.tenant_id  the client's tenant, if the scope is 'client'
-- With no scope set, every policy denies: reads return nothing and writes fail.

create extension if not exists citext;

create or replace function daloy_scope() returns text
  language sql stable as
$$ select coalesce(nullif(current_setting('daloy.scope', true), ''), 'none') $$;

create or replace function daloy_is_internal() returns boolean
  language sql stable as
$$ select daloy_scope() in ('system', 'staff') $$;

create or replace function daloy_current_user_id() returns uuid
  language sql stable as
$$ select nullif(current_setting('daloy.user_id', true), '')::uuid $$;

create or replace function daloy_can_see(t uuid) returns boolean
  language sql stable as
$$
  select daloy_is_internal()
      or (daloy_scope() = 'client'
          and t is not null
          and t = nullif(current_setting('daloy.tenant_id', true), '')::uuid)
$$;

create table tenants (
  id          uuid primary key default gen_random_uuid(),
  slug        text unique not null,
  name        text not null,
  created_at  timestamptz not null default now()
);

create table users (
  id             uuid primary key default gen_random_uuid(),
  email          citext unique not null,
  password_hash  text not null,
  role           text not null check (role in ('admin', 'engineer', 'support', 'client')),
  tenant_id      uuid references tenants,
  created_at     timestamptz not null default now(),
  -- clients belong to exactly one tenant; 3PL staff belong to none
  check ((role = 'client') = (tenant_id is not null))
);

create table sessions (
  id          text primary key,            -- SHA-256 of the session token, never the token
  user_id     uuid not null references users on delete cascade,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);
create index sessions_user_idx on sessions (user_id);

create table audit_log (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  actor_id     uuid references users on delete set null,
  tenant_id    uuid references tenants,
  action       text not null,
  target_type  text,
  target_id    text,
  detail       jsonb not null default '{}'
);
create index audit_log_at_idx on audit_log (at desc);

alter table tenants   enable row level security;
alter table tenants   force  row level security;
alter table users     enable row level security;
alter table users     force  row level security;
alter table sessions  enable row level security;
alter table sessions  force  row level security;
alter table audit_log enable row level security;
alter table audit_log force  row level security;

create policy tenants_select on tenants for select using (daloy_can_see(id));
create policy tenants_insert on tenants for insert with check (daloy_is_internal());
create policy tenants_update on tenants for update using (daloy_is_internal()) with check (daloy_is_internal());
create policy tenants_delete on tenants for delete using (daloy_is_internal());

create policy users_select on users for select
  using (daloy_can_see(tenant_id) or id = daloy_current_user_id());
create policy users_insert on users for insert with check (daloy_is_internal());
create policy users_update on users for update using (daloy_is_internal()) with check (daloy_is_internal());
create policy users_delete on users for delete using (daloy_is_internal());

create policy sessions_system on sessions for all
  using (daloy_scope() = 'system') with check (daloy_scope() = 'system');

create policy audit_select on audit_log for select using (daloy_is_internal());
create policy audit_insert on audit_log for insert with check (daloy_scope() <> 'none');

grant select, insert, update, delete on all tables in schema public to daloy_app;
grant usage, select on all sequences in schema public to daloy_app;
alter default privileges in schema public grant select, insert, update, delete on tables to daloy_app;
alter default privileges in schema public grant usage, select on sequences to daloy_app;
