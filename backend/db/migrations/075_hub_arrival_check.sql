-- 075 — What state a parcel was in when the hub took it (HUB-04).
--
-- Check-in at the hub only moved the status, so a parcel that arrived damaged or short
-- could not be told apart from one damaged later. The Hub Incharge now records how many
-- items came, against how many should have, and their condition. The photo goes to
-- order_proofs with kind 'hub' (060). hub_lat/lng is where the check was done.

alter table orders
  add column if not exists hub_received_at    timestamptz,
  add column if not exists hub_items_received integer,
  add column if not exists hub_items_expected integer,
  add column if not exists hub_condition      text,
  add column if not exists hub_note           text,
  add column if not exists hub_lat            double precision,
  add column if not exists hub_lng            double precision;

notify pgrst, 'reload schema';
