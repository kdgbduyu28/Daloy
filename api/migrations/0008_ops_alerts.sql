-- Ship-by times, the partner each message belongs to, and what is needed to watch both.

-- Hours from receiving an order to its first shipment leaving, per brand.
alter table tenants add column ship_within_hours int not null default 24 check (ship_within_hours between 1 and 720);

-- Null on orders from before this migration: they are not chased.
alter table orders add column ship_by timestamptz;
alter table orders add column ship_alert text check (ship_alert in ('due_soon', 'late'));
create index orders_ship_by_idx on orders (ship_by)
  where status in ('received', 'on_hold', 'processing', 'needs_attention');

-- Which partner a message talks to (null: internal messages).
alter table message_events add column partner text;
alter table dead_letters   add column partner text;
create index message_events_partner_idx on message_events (at) where partner is not null;
create index dead_letters_open_partner_idx on dead_letters (partner, tenant_id, id) where status = 'open';

-- Dead letters already parked get theirs, so they can be replayed by partner too. Row-level
-- security is forced even on the owner, so the update needs the system scope.
select set_config('daloy.scope', 'system', true);
update dead_letters set partner = case
  when type in ('wms.submit', 'wms.label', 'wms.cancel') then 'wms'
  when type in ('carrier.label', 'carrier.void') then 'carrier'
  when type in ('channel.fulfill', 'channel.cancel') and envelope #>> '{payload,channel}' in ('shopify', 'palengke', 'retailer')
    then envelope #>> '{payload,channel}'
  when type = 'channel.inventory' and envelope #>> '{payload,system}' in ('shopify', 'palengke') then envelope #>> '{payload,system}'
  when type = 'partner.webhook' then
    (select m.system from inbound_messages m where m.id::text = dead_letters.envelope #>> '{payload,inboundId}')
end
where envelope is not null;
