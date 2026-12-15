-- Public API (/v1) and partner webhooks: API keys, idempotency keys, business events,
-- webhook subscriptions, deliveries and their attempts.

create table api_keys (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants on delete cascade,
  name          text not null,
  prefix        text not null,                 -- first 12 characters, shown in the dashboard
  key_hash      text not null unique,          -- hex SHA-256 of the key, never the key
  created_by    uuid references users on delete set null,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
create index api_keys_tenant_idx on api_keys (tenant_id);

create table idempotency_keys (
  tenant_id     uuid not null references tenants on delete cascade,
  key           text not null,
  method        text not null,
  path          text not null,
  request_hash  text not null,
  status_code   int,
  response      jsonb,
  created_at    timestamptz not null default now(),
  primary key (tenant_id, key)
);
create index idempotency_keys_created_idx on idempotency_keys (created_at);

create table api_events (
  id          uuid primary key,                -- the envelope's messageId
  tenant_id   uuid not null references tenants on delete cascade,
  type        text not null,
  subject_id  uuid,
  data        jsonb not null,
  created_at  timestamptz not null default now()
);
create index api_events_tenant_idx on api_events (tenant_id, created_at desc);

create table webhook_subscriptions (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants on delete cascade,
  url                   text not null,
  events                text[] not null,       -- '{*}' means every event
  secret_sealed         text not null,         -- AES-256-GCM sealed { secret }
  enabled               boolean not null default true,
  disabled_reason       text,
  consecutive_failures  int not null default 0,
  description           text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index webhook_subscriptions_tenant_idx on webhook_subscriptions (tenant_id);

create table webhook_deliveries (
  id                bigint generated always as identity primary key,
  tenant_id         uuid not null references tenants on delete cascade,
  subscription_id   uuid not null references webhook_subscriptions on delete cascade,
  event_id          uuid not null references api_events on delete cascade,
  status            text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts          int not null default 0,
  next_attempt_at   timestamptz not null default now(),
  lease_until       timestamptz,
  last_status_code  int,
  last_error        text,
  delivered_at      timestamptz,
  created_at        timestamptz not null default now(),
  unique (subscription_id, event_id)
);
create index webhook_deliveries_due_idx on webhook_deliveries (status, next_attempt_at);
create index webhook_deliveries_sub_idx on webhook_deliveries (subscription_id, created_at desc);

create table webhook_attempts (
  id                bigint generated always as identity primary key,
  tenant_id         uuid not null references tenants on delete cascade,
  delivery_id       bigint not null references webhook_deliveries on delete cascade,
  at                timestamptz not null default now(),
  status_code       int,
  error             text,
  duration_ms       int not null,
  response_excerpt  text
);
create index webhook_attempts_delivery_idx on webhook_attempts (delivery_id, at);

-- The demo brands' webhook endpoints (a simulator: other companies' systems).
create table sim.brand_inbox (
  id           bigint generated always as identity primary key,
  tenant_slug  text not null,
  headers      jsonb not null,
  body         text not null,
  received_at  timestamptz not null default now()
);
create index brand_inbox_slug_idx on sim.brand_inbox (tenant_slug, received_at desc);
grant select, insert, update, delete on sim.brand_inbox to daloy_app;
grant usage, select on all sequences in schema sim to daloy_app;

-- API key lookups run in the system scope; staff manage keys. Clients never see key rows.
alter table api_keys enable row level security;
alter table api_keys force row level security;
create policy api_keys_internal on api_keys for all using (daloy_is_internal()) with check (daloy_is_internal());

do $$
declare t text;
begin
  foreach t in array array['idempotency_keys', 'api_events', 'webhook_subscriptions', 'webhook_deliveries', 'webhook_attempts'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy %I on %I for all using (daloy_can_see(tenant_id)) with check (daloy_can_see(tenant_id))', t || '_tenant', t);
  end loop;
end $$;
