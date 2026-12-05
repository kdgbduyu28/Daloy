-- Messaging backbone: transactional outbox, consumer dedupe, and a per-message event log
-- (the raw material for the order timeline).

create table outbox (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),
  exchange     text not null,
  routing_key  text not null,
  headers      jsonb not null default '{}',
  envelope     jsonb not null,
  sent_at      timestamptz
);
create index outbox_unsent_idx on outbox (id) where sent_at is null;

create table processed_messages (
  consumer      text not null,
  message_id    uuid not null,
  processed_at  timestamptz not null default now(),
  primary key (consumer, message_id)
);

create table message_events (
  id              bigint generated always as identity primary key,
  at              timestamptz not null default now(),
  correlation_id  text not null,
  message_id      uuid not null,
  tenant_id       uuid,
  type            text not null,
  event           text not null check (event in
                    ('published', 'consumed', 'skipped_duplicate', 'retried', 'parked', 'replayed', 'discarded')),
  queue           text,
  attempt         int not null,
  detail          jsonb not null default '{}'
);
create index message_events_correlation_idx on message_events (correlation_id, at);
create index message_events_message_idx on message_events (message_id);

alter table outbox             enable row level security;
alter table outbox             force  row level security;
alter table processed_messages enable row level security;
alter table processed_messages force  row level security;
alter table message_events     enable row level security;
alter table message_events     force  row level security;

-- Staff actions (e.g. replaying a dead letter) enqueue messages; only the relay reads and marks them.
create policy outbox_insert on outbox for insert with check (daloy_is_internal());
create policy outbox_select on outbox for select using (daloy_scope() = 'system');
create policy outbox_update on outbox for update using (daloy_scope() = 'system') with check (daloy_scope() = 'system');
create policy processed_system on processed_messages for all
  using (daloy_scope() = 'system') with check (daloy_scope() = 'system');

-- Clients may read their own tenant's events (the client portal shows order timelines).
create policy events_select on message_events for select using (daloy_can_see(tenant_id));
create policy events_insert on message_events for insert with check (daloy_is_internal());
