-- 073 — A pickup deadline once an agent has accepted (AGT-10).
--
-- Migration 070 gave a named agent 15 minutes to ACCEPT, and then nothing: an accepted
-- parcel could wait at the farm or the hub all day with nobody told. The clock now runs
-- from the moment the agent has accepted AND the parcel is ready to collect.
--
--   *_pickup_deadline  — collect by this time. NULL = no clock (not accepted yet, not
--                        ready yet, carried by the person who assigned it, or a legacy
--                        assignment).
--   *_late_alerted_at  — when the agent and their assigner were told it passed, so the
--                        sweep tells them once. Nothing is un-assigned: the agent may
--                        hold the parcel already, with the scan still queued offline.

alter table orders
  add column if not exists agent_pickup_deadline      timestamptz,
  add column if not exists agent_late_alerted_at      timestamptz,
  add column if not exists collection_pickup_deadline timestamptz,
  add column if not exists collection_late_alerted_at timestamptz;

create index if not exists idx_orders_agent_pickup_deadline
  on orders (agent_pickup_deadline)
  where agent_assign_status = 'accepted' and agent_late_alerted_at is null;
create index if not exists idx_orders_collection_pickup_deadline
  on orders (collection_pickup_deadline)
  where collection_assign_status = 'accepted' and collection_late_alerted_at is null;

notify pgrst, 'reload schema';
