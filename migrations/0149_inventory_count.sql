-- Year-end inventory count (Chuy, 12/1): the team counts every warehouse and tech vehicle on their phones; the admin
-- closes the count and downloads the number to enter in NetSuite for each item. Additive only: new tables, nothing
-- else touched. See docs/superpowers/specs/2026-12-01-inventory-count-design.md.

-- One count a year ("2026 Year-End"). Only one is open at a time.
create table if not exists inventory_counts (
  id          serial primary key,
  name        text not null,
  status      text not null default 'open' check (status in ('open', 'closed')),
  opened_at   timestamptz not null default now(),
  opened_by   text not null,
  closed_at   timestamptz,
  closed_by   text,
  -- Pulls on records completed before this day don't count (the day after the QuickBooks history ends).
  pull_start  date not null default '2026-08-22',
  -- The location groups as they were when the count started.
  locations   jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists inventory_counts_one_open on inventory_counts ((true)) where status = 'open';

-- One sheet per place: a parts room, an equipment site, or a tech's vehicle. Only equipment sheets take list mode.
create table if not exists inventory_sheets (
  id         serial primary key,
  count_id   int not null references inventory_counts (id) on delete cascade,
  name       text not null,
  location   text not null,
  kind       text not null check (kind in ('parts', 'vehicle', 'equipment')),
  mode       text not null default 'item' check (mode in ('item', 'list')),
  site       text,
  tech       text,
  sort       int not null default 0,
  done_at    timestamptz,
  done_by    text,
  constraint inventory_sheets_list_is_equipment check (mode = 'item' or kind = 'equipment')
);
create index if not exists inventory_sheets_count_idx on inventory_sheets (count_id);

-- One line per item (by item) or per machine (list mode) on a sheet. Blank qty = not counted; 0 = counted none.
create table if not exists inventory_lines (
  id                serial primary key,
  sheet_id          int not null references inventory_sheets (id) on delete cascade,
  billing_item_id   int references billing_items (id),
  asset_id          int references assets (id) on delete set null,
  free_description  text,
  free_part_number  text,
  found_model       text,
  found_serial      text,
  found_spot        text,
  found_note        text,
  qty               int check (qty >= 0),
  state             text check (state in ('there', 'missing', 'found')),
  -- The machine row's qty when the line was made (a bulk row of 36 carafes asks "How many are here?").
  record_qty        int,
  -- The machine's model and serial when the line was made, so the line still reads right if the unit is deleted.
  machine_model     text,
  machine_serial    text,
  source            text not null check (source in ('start', 'workbook', 'history', 'added', 'found', 'free')),
  -- The Technician Stock workbook's last count, for the admin's view only (counters never see it).
  workbook_qty      int,
  counted_at        timestamptz,
  counted_by        text,
  created_at        timestamptz not null default now()
);
create index if not exists inventory_lines_sheet_idx on inventory_lines (sheet_id);
create unique index if not exists inventory_lines_one_item on inventory_lines (sheet_id, billing_item_id)
  where billing_item_id is not null and asset_id is null;
create unique index if not exists inventory_lines_one_machine on inventory_lines (sheet_id, asset_id)
  where asset_id is not null;

-- Every value a line has had, who and when.
create table if not exists inventory_line_history (
  id         serial primary key,
  line_id    int not null references inventory_lines (id) on delete cascade,
  old_qty    int,
  new_qty    int,
  old_state  text,
  new_state  text,
  by         text not null,
  at         timestamptz not null default now()
);
create index if not exists inventory_line_history_line_idx on inventory_line_history (line_id);

-- Which NetSuite item a warehouse machine model counts as. Kept between counts.
create table if not exists inventory_model_items (
  model            text primary key,
  billing_item_id  int not null references billing_items (id),
  set_by           text not null,
  set_at           timestamptz not null default now()
);
create unique index if not exists inventory_model_items_key on inventory_model_items (lower(btrim(model)));

-- Lease / Loan units taken from account records, frozen when the count closes.
create table if not exists inventory_lease_snapshot (
  id               serial primary key,
  count_id         int not null references inventory_counts (id) on delete cascade,
  billing_item_id  int,
  units            int not null,
  problem          text check (problem in ('cant_place', 'not_set')),
  account          text,
  model            text,
  serial           text,
  part_number      text,
  taken_at         timestamptz not null default now()
);
create index if not exists inventory_lease_snapshot_count_idx on inventory_lease_snapshot (count_id);
