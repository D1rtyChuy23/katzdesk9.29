-- Year-end count (review, 12/2): a closed count's machines keep what they counted as when it closed. Without this, a
-- machine sold in January (its warehouse record changes) or a model tied to another item would change December's
-- numbers in a file built later. Close writes each machine line's item and stock class here; while the count is open
-- (or reopened) they're read live and these are ignored. Only adds two columns, null on every line before.
alter table inventory_lines add column if not exists frozen_item_id int references billing_items (id) on delete set null;
alter table inventory_lines add column if not exists frozen_stock_class text check (frozen_stock_class in ('katz', 'refurb', 'not-katz'));
