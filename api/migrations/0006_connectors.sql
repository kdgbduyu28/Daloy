-- Partner connections, inbound webhooks, tracking, inventory pushes and alerts.

create table connections (
  id               uuid primary key default gen_random_uuid(), -- also the webhook path id
  tenant_id        uuid references tenants,                    -- null for the shared WMS and courier
  system           text not null check (system in ('shopify', 'palengke', 'retailer', 'wms', 'carrier')),
  name             text not null,
  base_url         text not null,
  config           jsonb not null default '{}',                -- non-secret settings (shop domain, shop id)
  secrets          text not null,                              -- AES-256-GCM sealed JSON
  enabled          boolean not null default true,
  cursor           jsonb not null default '{}',                -- poll position
  last_success_at  timestamptz,
  last_error       text,
  last_error_at    timestamptz,
  created_at       timestamptz not null default now(),
  unique nulls not distinct (system, tenant_id)
);

create table inbound_messages (
  id             bigint generated always as identity primary key,
  connection_id  uuid not null references connections on delete cascade,
  tenant_id      uuid references tenants,
  system         text not null,
  topic          text not null,
  provider_id    text not null,      -- the partner's delivery id, else a hash of the body
  headers        jsonb not null,
  body           text not null,
  received_at    timestamptz not null default now(),
  processed_at   timestamptz,
  outcome        text,
  unique (connection_id, provider_id)
);
create index inbound_messages_received_idx on inbound_messages (received_at desc);

create table tracking (
  tracking_number  text primary key,
  tenant_id        uuid not null references tenants,
  order_id         uuid not null references orders,
  shipment         int not null,
  status           text not null,
  events           jsonb not null default '[]',
  updated_at       timestamptz not null default now()
);
create index tracking_order_idx on tracking (order_id);

create table inventory_pushes (
  connection_id   uuid not null references connections on delete cascade,
  tenant_id       uuid not null references tenants,
  channel_sku     text not null,
  available       int not null,
  pushed_at       timestamptz not null default now(),
  primary key (connection_id, channel_sku)
);

create table alerts (
  id               bigint generated always as identity primary key,
  tenant_id        uuid references tenants,
  severity         text not null check (severity in ('info', 'warning', 'critical')),
  kind             text not null,
  message          text not null,
  detail           jsonb not null default '{}',
  created_at       timestamptz not null default now(),
  sent_at          timestamptz,     -- sent to Slack (when a webhook is configured)
  acknowledged_at  timestamptz,
  acknowledged_by  uuid references users
);
create index alerts_open_idx on alerts (acknowledged_at, created_at desc);

-- Connections and inbound messages hold secrets and raw partner traffic: internal only.
do $$
declare t text;
begin
  foreach t in array array['connections', 'inbound_messages', 'alerts', 'inventory_pushes'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy %I on %I for all using (daloy_is_internal()) with check (daloy_is_internal())', t || '_internal', t);
  end loop;
  -- Clients may see the tracking of their own parcels.
  alter table tracking enable row level security;
  alter table tracking force row level security;
  create policy tracking_select on tracking for select using (daloy_can_see(tenant_id));
  create policy tracking_write on tracking for all using (daloy_is_internal()) with check (daloy_is_internal());
end $$;
