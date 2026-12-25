-- Fix for 008: the live-row cap in sync_guard() also rejected edits to existing
-- rows, because upserts fire BEFORE INSERT triggers. Run once in the Supabase
-- SQL Editor; safe to re-run.

begin;

create or replace function public.sync_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  live_limit integer;
  over_cap boolean := false;
begin
  -- An upsert fires this as an INSERT even when the row already exists, so only
  -- a genuinely new live row counts against the cap.
  if tg_op = 'INSERT' and new.deleted_at is null then
    if tg_table_name = 'synced_recipes' then
      live_limit := 10000;
      if not exists (
        select 1 from public.synced_recipes
         where user_id = new.user_id and id = new.id and deleted_at is null
      ) then
        select exists (
          select 1 from public.synced_recipes
           where user_id = new.user_id and deleted_at is null
           offset (live_limit - 1) limit 1
        ) into over_cap;
      end if;
    elsif tg_table_name = 'synced_folders' then
      live_limit := 1000;
      if not exists (
        select 1 from public.synced_folders
         where user_id = new.user_id and id = new.id and deleted_at is null
      ) then
        select exists (
          select 1 from public.synced_folders
           where user_id = new.user_id and deleted_at is null
           offset (live_limit - 1) limit 1
        ) into over_cap;
      end if;
    end if;

    if over_cap then
      raise exception 'sync row limit (%) exceeded for %', live_limit, tg_table_name
        using errcode = 'check_violation';
    end if;
  elsif tg_op = 'UPDATE' then
    if new.user_id <> old.user_id then
      raise exception 'user_id is immutable';
    end if;
    if new.client_updated_at <= old.client_updated_at then
      return null;
    end if;
    if new.schema_version < old.schema_version then
      return null;
    end if;
  end if;

  new.updated_at := clock_timestamp();
  return new;
end;
$$;

commit;
