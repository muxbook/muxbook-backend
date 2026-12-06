-- A queued payout goes through two transactions: the one that queued it, then
-- the one that executed or cancelled it. tx_hash keeps the latest one (the
-- send, or the queue transaction while the payout waits); these columns keep
-- the queue and cancel transactions so neither is lost.
alter table payout_requests
  add column queue_tx_hash  text,
  add column cancel_tx_hash text;

-- Fill them in for payouts whose events were indexed before this migration.
update payout_requests p
   set queue_tx_hash = e.tx_hash
  from chain_events e
 where e.kind = 'payout_queued'
   and (e.body->>'payoutId')::numeric = p.chain_payout_id;

update payout_requests p
   set cancel_tx_hash = e.tx_hash
  from chain_events e
 where e.kind = 'payout_cancelled'
   and (e.body->>'payoutId')::numeric = p.chain_payout_id;
