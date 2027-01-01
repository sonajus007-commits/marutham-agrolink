-- 076 — When the VCO will come to collect (SEL-20).
--
-- A seller packed an order and then waited, with no idea when anyone would come. The VCO
-- now picks a time window for a village's parcels; the seller is told and sees it on the
-- order. Cleared when a visit comes back without the parcel (collection-failed), so an old
-- promise never stays on screen.

alter table orders
  add column if not exists collection_visit_from timestamptz,
  add column if not exists collection_visit_to   timestamptz;

notify pgrst, 'reload schema';
