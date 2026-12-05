-- Parked messages, copied out of RabbitMQ so people can inspect, edit, replay or discard them
-- (and so the broker's queued-message cap is never at risk).

create table dead_letters (
  id              bigint generated always as identity primary key,
  parked_at       timestamptz not null default now(),
  queue           text not null,
  message_id      uuid,
  correlation_id  text,
  tenant_id       uuid,
  type            text,
  attempt         int,
  envelope        jsonb,
  raw_body        text,               -- only when the body was not a Daloy envelope
  error           text not null,
  failures        jsonb not null default '[]',
  status          text not null default 'open' check (status in ('open', 'replayed', 'discarded')),
  resolved_by     uuid references users on delete set null,
  resolved_at     timestamptz,
  resolution      jsonb
);
-- A parked message redelivered to the parking consumer must not become two dead letters.
create unique index dead_letters_message_uidx on dead_letters (message_id) where message_id is not null;
create index dead_letters_status_idx on dead_letters (status, parked_at desc);

alter table dead_letters enable row level security;
alter table dead_letters force  row level security;

create policy dead_letters_select on dead_letters for select using (daloy_is_internal());
create policy dead_letters_insert on dead_letters for insert with check (daloy_scope() = 'system');
create policy dead_letters_update on dead_letters for update
  using (daloy_is_internal()) with check (daloy_is_internal());
