-- Pre-inspection templates (Chuy, 12/4). A named house template of one install's machines:
-- mode (new or existing), the hole-cored answer, each check's Pass/Fail/N/A and notes, and a copy of the photos.
-- Any install can apply one. Applying writes onto that card; saving does not change the source card.
-- Photos are their own rows here (the bytes copied). Deleting a template does not blank a card that already used it.
-- No foreign key to installs: deleting an install leaves the template.

create table if not exists preinspect_templates (
  id                serial primary key,
  name              text not null,
  source_install_id int,
  created_by        text,
  created_at        timestamptz not null default now()
);

create unique index if not exists preinspect_templates_name_uidx
  on preinspect_templates (lower(name));

create table if not exists preinspect_template_units (
  id           serial primary key,
  template_id  int not null references preinspect_templates (id) on delete cascade,
  position     int not null,
  model        text not null,
  visit_kind   text,
  core_needed  text,
  note         text,
  unique (template_id, position)
);

create table if not exists preinspect_template_items (
  id        serial primary key,
  unit_id   int not null references preinspect_template_units (id) on delete cascade,
  category  text not null,
  status    text not null,
  notes     text,
  unique (unit_id, category)
);

create table if not exists preinspect_template_photos (
  id        serial primary key,
  unit_id   int not null references preinspect_template_units (id) on delete cascade,
  category  text not null,
  caption   text,
  mime      text not null default 'image/jpeg',
  data_url  text not null
);

create index if not exists preinspect_template_photos_unit_idx
  on preinspect_template_photos (unit_id, category);
