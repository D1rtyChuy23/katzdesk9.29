-- Techs linked to their Desk sign-in (Chuy, 12/3: "make it easy to notify or show the techs what is pending for them
-- when they open the app"). The roster has names only, and two techs can share a name ("Oliver Garcia", "Jesus
-- Garcia"), so "For You" and the assignment pings go by this link, set by the roster's editor, never by a name match.
--
-- desk_techs is made by the app the first time the roster is read (ensureRoster in src/lib/ops/roster.ts), with this
-- column. On a database where the app hasn't made it yet, there is nothing to change here.
alter table if exists desk_techs add column if not exists user_id text;

do $$
begin
  if to_regclass('desk_techs') is null then
    return;
  end if;
  -- One tech per sign-in.
  create unique index if not exists desk_techs_user_uidx on desk_techs (user_id) where user_id is not null;
end $$;
