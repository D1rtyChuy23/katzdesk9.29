-- Pre-inspection templates (Grok through Chuy, approved by Jesus 12/4). A site's pre-inspection saved once, to fill
-- another install's empty checks: each machine's model, visit kind, core-hole answer, note, each check's status and
-- notes, and its photos, byte-copied (never rows shared with an install). The visit itself (inspector, date, site
-- contact, overall notes, override) and serials are not kept. A house list: any install can use any template.
-- New tables only. Deleting a template takes its own units, checks and photos with it, and nothing else.

create table if not exists preinspect_templates (
  id                 serial primary key,
  name               text not null,
  created_by         text,                 -- the desk sign-in's user id, for Delete (its creator or an Admin)
  created_by_name    text,
  created_at         timestamptz not null default now(),
  source_install_id  int references installs (id) on delete set null
);
create unique index if not exists preinspect_templates_name_idx on preinspect_templates (lower(btrim(name)));

create table if not exists preinspect_template_units (
  id           serial primary key,
  template_id  int not null references preinspect_templates (id) on delete cascade,
  sort         int not null,
  model        text not null default '',   -- the catalog model, else the name on the account
  name         text not null default '',   -- the name on the account
  visit_kind   text,                       -- 'new' | 'existing', only when someone chose it
  core_needed  text,                       -- 'yes' | 'no'
  note         text
);
create index if not exists preinspect_template_units_tpl_idx on preinspect_template_units (template_id, sort);

create table if not exists preinspect_template_items (
  unit_id   int not null references preinspect_template_units (id) on delete cascade,
  category  text not null,
  status    text not null default 'Not inspected',
  notes     text,
  primary key (unit_id, category)
);

create table if not exists preinspect_template_photos (
  id        serial primary key,
  unit_id   int not null references preinspect_template_units (id) on delete cascade,
  category  text not null,
  caption   text,
  mime      text not null default 'image/jpeg',
  data_url  text not null,
  sort      int not null default 0
);
create index if not exists preinspect_template_photos_unit_idx on preinspect_template_photos (unit_id, category, sort);
