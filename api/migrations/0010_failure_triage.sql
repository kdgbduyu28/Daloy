-- Failure triage: confirmed causes of past failures (searched to explain new ones), and a ledger of
-- optional AI calls, which is also what the spend cap is counted from.

create table triage_incidents (
  id              bigint generated always as identity primary key,
  -- Null: the failure belonged to no brand (a shared partner's connection, an unreadable message).
  tenant_id       uuid,
  dead_letter_id  bigint unique references dead_letters on delete cascade,
  connection_id   uuid references connections on delete cascade,
  partner         text,
  message_type    text,
  http_status     int,
  error_code      text,
  -- Known technical words of the error only (src/triage/redact.ts), never its raw text.
  error_words     text not null default '',
  fingerprint     text not null,
  rules_cause     text not null,
  ai_cause        text,
  cause           text not null,       -- what staff say it really was
  note            text not null default '',
  recorded_by     uuid references users on delete set null,
  recorded_at     timestamptz not null default now(),
  search          tsvector generated always as
    (to_tsvector('english', replace(coalesce(error_code, ''), '_', ' ') || ' ' || error_words || ' ' || note)) stored,
  check (num_nonnulls(dead_letter_id, connection_id) = 1)
);
create index triage_incidents_search_idx on triage_incidents using gin (search);
create index triage_incidents_fingerprint_idx on triage_incidents (fingerprint);

create table triage_ai_calls (
  id              bigint generated always as identity primary key,
  at              timestamptz not null default now(),
  dead_letter_id  bigint references dead_letters on delete cascade,
  connection_id   uuid references connections on delete cascade,
  requested_by    uuid references users on delete set null,
  provider        text not null,
  model           text not null,
  -- Millionths of a US dollar. The most the call can cost until it ends, then what it did cost.
  cost_micros     bigint not null check (cost_micros >= 0),
  input_tokens    int,
  output_tokens   int,
  outcome         text not null default 'pending'
    check (outcome in ('pending', 'ok', 'timeout', 'provider_error', 'invalid_answer')),
  answer          jsonb,               -- only one that passed every check
  check (num_nonnulls(dead_letter_id, connection_id) = 1)
);
create index triage_ai_calls_at_idx on triage_ai_calls (at);
create index triage_ai_calls_dead_letter_idx on triage_ai_calls (dead_letter_id, id desc);
create index triage_ai_calls_connection_idx on triage_ai_calls (connection_id, id desc);

-- Staff only, like the dead letters and connections they describe.
do $$
declare t text;
begin
  foreach t in array array['triage_incidents', 'triage_ai_calls'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('create policy %I on %I for all using (daloy_is_internal()) with check (daloy_is_internal())', t || '_internal', t);
  end loop;
end $$;
