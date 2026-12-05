-- Simulated partner systems (Shopify, Palengke Marketplace, Sari Retail Group, Pantalan WMS,
-- Bilis Express). They stand in for other companies, so they keep their own data in their own
-- schema and Daloy reaches them only over HTTP. No row-level security: only the simulator routes
-- and ticks touch these tables.

create schema sim;

create sequence sim.order_seq start 5000001;

create table sim.accounts (
  id           uuid primary key default gen_random_uuid(),
  system       text not null check (system in ('shopify', 'palengke', 'retailer', 'wms', 'carrier')),
  tenant_slug  text,                     -- null for the shared WMS and carrier accounts
  name         text not null,
  credentials  jsonb not null,
  webhook_url  text,
  created_at   timestamptz not null default now(),
  unique nulls not distinct (system, tenant_slug)
);

create table sim.products (
  id            bigint generated always as identity primary key,
  tenant_slug   text not null,
  channel_sku   text not null,
  warehouse_sku text not null,
  title         text not null,
  price_minor   int not null,
  currency      text not null default 'PHP',
  unique (tenant_slug, channel_sku)
);

create table sim.channel_stock (
  account_id  uuid not null references sim.accounts on delete cascade,
  sku         text not null,
  available   int not null,
  updated_at  timestamptz not null default now(),
  primary key (account_id, sku)
);

create table sim.inventory (
  client_code   text not null,
  warehouse_sku text not null,
  on_hand       int not null check (on_hand >= 0),
  reserved      int not null default 0 check (reserved >= 0),
  weight_grams  int not null,
  primary key (client_code, warehouse_sku)
);

create table sim.orders (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null references sim.accounts on delete cascade,
  external_id  text not null,
  number       text not null unique,
  status       text not null,
  payload      jsonb not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (account_id, external_id)
);
create index orders_updated_idx on sim.orders (account_id, updated_at, id);

create table sim.wms_orders (
  id                    uuid primary key default gen_random_uuid(),
  client_code           text not null,
  external_ref          text not null,
  channel_order_number  text,
  lines                 jsonb not null,
  ship_to               jsonb not null,
  status                text not null check (status in ('accepted', 'picking', 'packed', 'labelled', 'shipped', 'cancelled')),
  packed                jsonb,
  label                 jsonb,
  next_step_at          timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (client_code, external_ref)
);
create index wms_orders_due_idx on sim.wms_orders (next_step_at) where next_step_at is not null;

create table sim.shipments (
  tracking_number  text primary key,
  client_code      text not null,
  reference        text not null,
  service          text not null,
  parcel           jsonb not null,
  ship_to          jsonb not null,
  amount_minor     int not null,
  status           text not null check (status in ('label_created', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'voided')),
  events           jsonb not null default '[]',
  next_step_at     timestamptz,
  created_at       timestamptz not null default now(),
  unique (client_code, reference)
);
create index shipments_due_idx on sim.shipments (next_step_at) where next_step_at is not null;

create table sim.chaos (
  id          bigint generated always as identity primary key,
  system      text not null,
  account_id  uuid references sim.accounts on delete cascade,
  settings    jsonb not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now(),
  unique nulls not distinct (system, account_id)
);

create table sim.scenario_runs (
  id          bigint generated always as identity primary key,
  scenario    text not null,
  started_by  uuid,
  started_at  timestamptz not null default now(),
  ends_at     timestamptz not null
);

create table sim.webhook_deliveries (
  id               bigint generated always as identity primary key,
  account_id       uuid references sim.accounts on delete cascade,
  system           text not null,
  topic            text not null,
  url              text not null,
  headers          jsonb not null,
  body             text not null,
  status           text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts         int not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_status      int,
  last_error       text,
  created_at       timestamptz not null default now()
);
create index webhook_deliveries_due_idx on sim.webhook_deliveries (status, next_attempt_at);

create table sim.generator_state (
  id                 int primary key check (id = 1),
  last_heartbeat_at  timestamptz,
  last_order_at      timestamptz,
  next_order         jsonb          -- set by a scenario: what the next generated order must be
);
insert into sim.generator_state (id) values (1);

grant usage on schema sim to daloy_app;
grant select, insert, update, delete on all tables in schema sim to daloy_app;
grant usage, select on all sequences in schema sim to daloy_app;
