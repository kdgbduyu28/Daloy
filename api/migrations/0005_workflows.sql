-- Canonical orders, the stock ledger and the workflow engine's state.

create table orders (
  id                    uuid primary key default gen_random_uuid(),
  tenant_id             uuid not null references tenants,
  channel               text not null check (channel in ('shopify', 'palengke', 'retailer', 'api')),
  channel_order_id      text not null,
  channel_order_number  text not null,
  status                text not null default 'received' check (status in (
                          'received', 'on_hold', 'processing', 'partially_shipped', 'shipped',
                          'cancelling', 'cancelled', 'return_expected', 'needs_attention')),
  hold_reason           text,
  customer              jsonb not null,
  ship_to               jsonb not null,
  lines                 jsonb not null,
  currency              text not null default 'PHP',
  total_minor           bigint not null,
  placed_at             timestamptz not null,
  received_at           timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (tenant_id, channel, channel_order_id)
);
create index orders_tenant_status_idx on orders (tenant_id, status, received_at desc);
create index orders_received_idx on orders (received_at desc);

create table order_timeline (
  id        bigint generated always as identity primary key,
  tenant_id uuid not null references tenants,
  order_id  uuid not null references orders on delete cascade,
  at        timestamptz not null default now(),
  kind      text not null,
  message   text not null,
  detail    jsonb not null default '{}'
);
create index order_timeline_order_idx on order_timeline (order_id, id);

create table sku_mappings (
  tenant_id      uuid not null references tenants,
  channel        text not null,            -- '*' applies to every channel
  channel_sku    text not null,
  warehouse_sku  text not null,
  primary key (tenant_id, channel, channel_sku)
);

create table inventory_levels (
  tenant_id      uuid not null references tenants,
  warehouse_sku  text not null,
  on_hand        int not null check (on_hand >= 0),
  reserved       int not null default 0 check (reserved >= 0),
  safety_buffer  int not null default 0 check (safety_buffer >= 0),
  updated_at     timestamptz not null default now(),
  primary key (tenant_id, warehouse_sku)
);

create table inventory_reservations (
  id             bigint generated always as identity primary key,
  tenant_id      uuid not null references tenants,
  order_id       uuid not null references orders on delete cascade,
  warehouse_sku  text not null,
  qty            int not null check (qty > 0),
  consumed       int not null default 0 check (consumed >= 0 and consumed <= qty),
  status         text not null default 'held' check (status in ('held', 'consumed', 'released')),
  updated_at     timestamptz not null default now(),
  unique (order_id, warehouse_sku)
);

create table workflow_runs (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants,
  type          text not null,
  subject_id    uuid not null,
  state         text not null default 'running' check (state in ('running', 'held', 'cancelling', 'completed', 'cancelled', 'failed')),
  version       int not null default 1,
  context       jsonb not null,
  current_step  text,
  step_attempt  int not null default 1,
  waiting       boolean not null default false,
  deadline_at   timestamptz,
  hold_reason   text,
  comp_queue    text[] not null default '{}',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  finished_at   timestamptz,
  unique (type, subject_id)
);
create index workflow_runs_deadline_idx on workflow_runs (deadline_at) where deadline_at is not null;

create table workflow_steps (
  id           bigint generated always as identity primary key,
  tenant_id    uuid not null references tenants,
  run_id       uuid not null references workflow_runs on delete cascade,
  step         text not null,
  kind         text not null check (kind in ('forward', 'compensation')),
  attempt      int not null default 1,
  status       text not null check (status in ('running', 'done', 'held', 'failed', 'ignored')),
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  error        text,
  detail       jsonb not null default '{}'
);
create index workflow_steps_run_idx on workflow_steps (run_id, id);

-- Same policy on every tenant table: clients read their own tenant; only internal scopes write.
do $$
declare t text;
begin
  foreach t in array array['orders', 'order_timeline', 'sku_mappings', 'inventory_levels',
                           'inventory_reservations', 'workflow_runs', 'workflow_steps'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy %I on %I for select using (daloy_can_see(tenant_id))', t || '_select', t);
    execute format('create policy %I on %I for insert with check (daloy_is_internal())', t || '_insert', t);
    execute format('create policy %I on %I for update using (daloy_is_internal()) with check (daloy_is_internal())', t || '_update', t);
    execute format('create policy %I on %I for delete using (daloy_is_internal())', t || '_delete', t);
  end loop;
end $$;

-- The brand's client code at the 3PL's warehouse (Pantalan WMS identifies brands by it).
alter table tenants add column wms_client_code text unique;
