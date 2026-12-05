-- Muxbook ledger schema.
--
-- Amounts are token base units (i128 on chain) stored as NUMERIC(39,0).
-- Sub-account ids are u64 on chain, stored as NUMERIC(20,0).

-- Registered customers. Sub-account 0 is the suspense sub-account (deposits
-- to the plain C… address) and is never a customer.
create table customers (
  sub_id       numeric(20,0) primary key check (sub_id > 0),
  label        text,
  external_ref text unique,
  created_at   timestamptz not null default now()
);
create sequence customer_sub_id_seq start 1;

-- Every chain event the indexer has applied, keyed by the RPC event id.
create table chain_events (
  id           text primary key,
  ledger       integer not null,
  closed_at    timestamptz not null,
  tx_hash      text not null,
  contract_id  text not null,
  kind         text not null,
  body         jsonb not null,
  processed_at timestamptz not null default now()
);
create index chain_events_ledger_idx on chain_events (ledger);

-- Double-entry journal. Each entry comes from exactly one chain event.
create table journal_entries (
  id             bigserial primary key,
  chain_event_id text not null unique references chain_events (id),
  kind           text not null,
  token          text not null,
  description    text not null,
  created_at     timestamptz not null default now()
);

-- Postings use signed amounts: debits are positive, credits negative.
-- Accounts: 'onchain' (asset), 'sub:<id>' (what each sub-account is owed),
-- 'pending' (queued payouts), 'clawback' (issuer clawbacks to attribute).
create table postings (
  id       bigserial primary key,
  entry_id bigint not null references journal_entries (id),
  account  text not null,
  token    text not null,
  amount   numeric(39,0) not null check (amount <> 0)
);
create index postings_account_idx on postings (account, token);
create index postings_entry_idx on postings (entry_id);

-- Each journal entry must balance. Checked at commit, after all its postings
-- are inserted.
create function check_entry_balanced() returns trigger as $$
declare
  total numeric;
begin
  select coalesce(sum(amount), 0) into total from postings where entry_id = new.entry_id;
  if total <> 0 then
    raise exception 'journal entry % does not balance (sum %)', new.entry_id, total;
  end if;
  return null;
end;
$$ language plpgsql;

create constraint trigger postings_balanced
  after insert or update on postings
  deferrable initially deferred
  for each row execute function check_entry_balanced();

-- Payouts requested through the API.
-- States: submitting → submitted → sent | queued → sent | cancelled; or failed.
create table payout_requests (
  id              uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique,
  sub_id          numeric(20,0) not null,
  token           text not null,
  destination     text not null,
  amount          numeric(39,0) not null check (amount > 0),
  reference       text not null unique,
  mode            text not null check (mode in ('immediate', 'queued')),
  state           text not null,
  chain_payout_id numeric(20,0) unique,
  release_at      timestamptz,
  tx_hash         text,
  error           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index payout_requests_sub_idx on payout_requests (sub_id, token, state);

-- Book transfers requested through the API.
-- States: submitting → submitted → recorded; or failed.
create table book_transfer_requests (
  id              uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique,
  from_sub        numeric(20,0) not null,
  to_sub          numeric(20,0) not null,
  token           text not null,
  amount          numeric(39,0) not null check (amount > 0),
  reference       text not null unique,
  state           text not null,
  tx_hash         text,
  error           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- Where the indexer is. One row.
create table indexer_state (
  id          smallint primary key default 1 check (id = 1),
  cursor      text,
  last_ledger integer not null,
  updated_at  timestamptz not null default now()
);

-- Each comparison of the ledger with the chain.
create table reconciliations (
  id             bigserial primary key,
  token          text not null,
  ledger_balance numeric(39,0) not null,
  chain_balance  numeric(39,0),
  difference     numeric(39,0),
  status         text not null check (status in ('matched', 'mismatch', 'indexer_behind', 'error')),
  indexed_ledger integer,
  latest_ledger  integer,
  detail         text,
  created_at     timestamptz not null default now()
);
create index reconciliations_token_idx on reconciliations (token, created_at desc);

-- Outbox of webhook notifications.
create table webhook_deliveries (
  id              bigserial primary key,
  event_type      text not null,
  payload         jsonb not null,
  attempts        integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  delivered_at    timestamptz,
  last_error      text,
  created_at      timestamptz not null default now()
);
create index webhook_due_idx on webhook_deliveries (next_attempt_at) where delivered_at is null;
