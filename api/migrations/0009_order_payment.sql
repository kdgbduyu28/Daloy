-- What the buyer pays besides the goods, cash on delivery, and a note for the courier.
-- All optional: null means the channel or client did not say.

alter table orders add column shipping_fee_minor int check (shipping_fee_minor >= 0);
alter table orders add column other_fees_minor   int check (other_fees_minor >= 0);
alter table orders add column discount_minor     int check (discount_minor >= 0);
alter table orders add column payment_method     text check (payment_method in ('prepaid', 'cod'));
alter table orders add column cod_amount_minor   int check (cod_amount_minor > 0);
alter table orders add column delivery_notes     text;   -- personal data, like ship_to
alter table orders add constraint orders_cod_check
  check ((payment_method is not distinct from 'cod') = (cod_amount_minor is not null));

-- The simulated courier collects the cash and reads the note.
alter table sim.shipments add column cod_amount_minor int check (cod_amount_minor > 0);
alter table sim.shipments add column delivery_notes   text;
