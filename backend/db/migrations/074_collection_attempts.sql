-- 074 — A collection visit that came back empty (VCO-03).
--
-- At the farm gate a VCO could only verify. When the seller was away or the parcel was
-- not packed, nothing was recorded and nobody was told. The order stays 'Packed' for the
-- next visit; these count the visits and keep the latest reason (the code, as sent by the
-- app). Mirrors delivery_attempts (058). Rejected produce needs no column: a rejected line
-- moves to declined_order_items (065), and a wholly rejected parcel is cancelled.

alter table orders
  add column if not exists collection_attempts       integer not null default 0,
  add column if not exists last_collection_failure    text,
  add column if not exists last_collection_failure_at timestamptz;

notify pgrst, 'reload schema';
