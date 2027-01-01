-- 077 — Every hub a parcel passes through (HUB-08, owner decision DEC-17).
--
-- Only the last hub booked a parcel in ('At Hub'). One sent from the seller's hub to
-- another was 'In Transit' the whole way, so nobody could say which hub had it. It stays
-- 'In Transit' between hubs, and each stop on the way is a row here. The columns on
-- orders say where it is now: stop_hub_id is the last hub that took it in, stop_left_at
-- when that hub sent it on (null = still there), next_hub_id where it was sent.
-- Arrival at the last hub stays on orders (075). Trucks and load lists are not modelled.

create table if not exists hub_stops (
  id             uuid primary key default gen_random_uuid(),
  order_id       uuid not null references orders(id) on delete cascade,
  hub_id         uuid not null references hubs(id),
  arrived_at     timestamptz not null default now(),
  arrived_by     uuid references users(id) on delete set null,
  items_received integer not null,
  items_expected integer not null,
  condition      text not null,
  note           text,
  lat            double precision,
  lng            double precision,
  left_at        timestamptz,
  left_by        uuid references users(id) on delete set null,
  next_hub_id    uuid references hubs(id)
);
create index if not exists hub_stops_order_idx on hub_stops (order_id);
alter table hub_stops enable row level security;

alter table orders
  add column if not exists stop_hub_id  uuid references hubs(id),
  add column if not exists stop_left_at timestamptz,
  add column if not exists next_hub_id  uuid references hubs(id);

notify pgrst, 'reload schema';
