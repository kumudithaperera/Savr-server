-- Morsel: performance, scalability, RLS InitPlan, atomic triggers & RPCs.
--
-- Run once in the Supabase SQL editor after 001..007. Fully idempotent and safe
-- to re-run.
--
-- What changes:
--   1. Wraps auth.uid() and public.has_plus() in scalar subqueries across
--      has_plus(), subscriptions, synced_*, and storage.objects policies so
--      Postgres evaluates them once per statement (InitPlan) instead of per row.
--      Also enforces 1-level folder depth on user-recipe-images upload/replace.
--   2. Adds missing partial composite indexes for Discover, Recipe Feed,
--      Ideas Board, comments, votes, and admin queues; drops redundant
--      community_reports_target_idx.
--   3. Replaces O(K) re-scan / READ COMMITTED lost-update counter & report
--      triggers with O(1) atomic delta updates.
--   4. Adds atomic RPCs:
--        - process_revenuecat_event(...)
--        - community_board_counts(...)
--        - claim_community_blocks(...)
--        - prune_sync_tombstones(...)
--   5. Adds per-user live row soft caps in sync_guard().

begin;

-- ===========================================================================
-- 1. RLS InitPlan optimization (scalar subqueries) & 1-level storage depth
-- ===========================================================================

create or replace function public.has_plus()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.subscriptions s
     where s.user_id = (select auth.uid())
       and s.plan = 'plus'
       and (s.expires_at is null or s.expires_at > now())
  );
$$;

revoke all on function public.has_plus() from public, anon;
grant execute on function public.has_plus() to authenticated;

drop policy if exists "read own subscription" on public.subscriptions;
create policy "read own subscription"
  on public.subscriptions
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

do $$
declare
  t text;
begin
  foreach t in array array['synced_recipes', 'synced_folders', 'synced_recipe_folders'] loop
    execute format('drop policy if exists "read own rows" on public.%I', t);
    execute format(
      'create policy "read own rows" on public.%I for select to authenticated
         using (user_id = (select auth.uid()))', t);

    execute format('drop policy if exists "plus members insert own rows" on public.%I', t);
    execute format(
      'create policy "plus members insert own rows" on public.%I for insert to authenticated
         with check (user_id = (select auth.uid()) and (select public.has_plus()))', t);

    execute format('drop policy if exists "plus members update own rows" on public.%I', t);
    execute format(
      'create policy "plus members update own rows" on public.%I for update to authenticated
         using (user_id = (select auth.uid()) and (select public.has_plus()))
         with check (user_id = (select auth.uid()) and (select public.has_plus()))', t);
  end loop;
end;
$$;

drop policy if exists "sync images: read own" on storage.objects;
create policy "sync images: read own" on storage.objects for select to authenticated
  using (
    bucket_id = 'user-recipe-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "sync images: plus members upload own" on storage.objects;
create policy "sync images: plus members upload own" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'user-recipe-images'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (select public.has_plus())
  );

drop policy if exists "sync images: plus members replace own" on storage.objects;
create policy "sync images: plus members replace own" on storage.objects for update to authenticated
  using (
    bucket_id = 'user-recipe-images'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (select public.has_plus())
  )
  with check (
    bucket_id = 'user-recipe-images'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (select public.has_plus())
  );

drop policy if exists "sync images: delete own" on storage.objects;
create policy "sync images: delete own" on storage.objects for delete to authenticated
  using (
    bucket_id = 'user-recipe-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- ===========================================================================
-- 2. Partial composite indexes & redundant index cleanup
-- ===========================================================================

-- recipe_index
create index if not exists recipe_index_category_popular_idx
  on public.recipe_index (category, save_count desc, created_at desc)
  where not hidden;

create index if not exists recipe_index_category_new_idx
  on public.recipe_index (category, created_at desc)
  where not hidden;

create index if not exists recipe_index_calories_popular_idx
  on public.recipe_index (calories, save_count desc)
  where not hidden and calories is not null;

create index if not exists recipe_index_total_minutes_idx
  on public.recipe_index (total_minutes)
  where not hidden and total_minutes is not null;

drop index if exists public.recipe_index_unclassified_idx;
create index if not exists recipe_index_unclassified_idx
  on public.recipe_index (created_at)
  where classified_at is null and not hidden;

-- recipe_posts
create index if not exists recipe_posts_category_popular_idx
  on public.recipe_posts (category, save_count desc, created_at desc)
  where not hidden and not removed;

create index if not exists recipe_posts_calories_popular_idx
  on public.recipe_posts (calories, save_count desc)
  where not hidden and not removed and calories is not null;

create index if not exists recipe_posts_total_minutes_idx
  on public.recipe_posts (total_minutes)
  where not hidden and not removed and total_minutes is not null;

create index if not exists recipe_posts_most_remixed_idx
  on public.recipe_posts (remix_count desc, save_count desc, created_at desc)
  where not hidden and not removed;

drop index if exists public.recipe_posts_remix_idx;
create index if not exists recipe_posts_remix_idx
  on public.recipe_posts (remix_of, save_count desc, created_at desc)
  where remix_of is not null and not hidden and not removed;

-- community_posts
create index if not exists community_posts_shipped_idx
  on public.community_posts (shipped_at desc nulls last, created_at desc)
  where status = 'shipped' and not hidden;

-- community_comments & recipe_comments (visible rows only)
create index if not exists community_comments_visible_post_idx
  on public.community_comments (post_id, created_at)
  where not hidden and not removed;

create index if not exists recipe_comments_visible_post_idx
  on public.recipe_comments (post_id, created_at)
  where not hidden and not removed;

-- community_votes: covering index for per-page vote lookups
create index if not exists community_votes_voter_post_idx
  on public.community_votes (voter_hash, post_id) include (value);

-- Redundant: community_reports_target_reporter_kind_key already starts with (target_type, target_id).
drop index if exists public.community_reports_target_idx;

-- Partial admin-queue indexes
create index if not exists community_posts_admin_queue_idx
  on public.community_posts (created_at desc)
  where (hidden or report_count > 0 or needs_review) and status <> 'removed';

create index if not exists community_comments_admin_queue_idx
  on public.community_comments (created_at desc)
  where (hidden or report_count > 0 or needs_review) and not removed;

create index if not exists recipe_posts_admin_queue_idx
  on public.recipe_posts (created_at desc)
  where (hidden or report_count > 0 or needs_review) and not removed;

create index if not exists recipe_comments_admin_queue_idx
  on public.recipe_comments (created_at desc)
  where (hidden or report_count > 0 or needs_review) and not removed;

create index if not exists recipe_index_admin_queue_idx
  on public.recipe_index (created_at desc)
  where hidden or report_count > 0;

-- Partial live-row indexes supporting sync_guard() cap checks & tombstone pruning
create index if not exists synced_recipes_live_user_idx
  on public.synced_recipes (user_id)
  where deleted_at is null;

create index if not exists synced_folders_live_user_idx
  on public.synced_folders (user_id)
  where deleted_at is null;

create index if not exists synced_recipes_tombstones_idx
  on public.synced_recipes (updated_at)
  where deleted_at is not null;

create index if not exists synced_folders_tombstones_idx
  on public.synced_folders (updated_at)
  where deleted_at is not null;

create index if not exists synced_recipe_folders_tombstones_idx
  on public.synced_recipe_folders (updated_at)
  where deleted_at is not null;

-- ===========================================================================
-- 3. Atomic O(1) counter & report triggers (eliminates READ COMMITTED races)
-- ===========================================================================

create or replace function public.community_refresh_score() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    update public.community_posts
       set score = score + new.value
     where id = new.post_id;
  elsif tg_op = 'DELETE' then
    update public.community_posts
       set score = score - old.value
     where id = old.post_id;
  elsif tg_op = 'UPDATE' then
    if old.post_id = new.post_id then
      if old.value is distinct from new.value then
        update public.community_posts
           set score = score + (new.value - old.value)
         where id = new.post_id;
      end if;
    else
      update public.community_posts
         set score = score - old.value
       where id = old.post_id;
      update public.community_posts
         set score = score + new.value
       where id = new.post_id;
    end if;
  end if;
  return null;
end;
$$;

drop trigger if exists community_votes_score on public.community_votes;
create trigger community_votes_score
  after insert or update or delete on public.community_votes
  for each row execute function public.community_refresh_score();

create or replace function public.community_refresh_comment_count() returns trigger
language plpgsql set search_path = public as $$
declare
  was_visible boolean := tg_op in ('UPDATE', 'DELETE') and not old.hidden and not old.removed;
  is_visible  boolean := tg_op in ('INSERT', 'UPDATE') and not new.hidden and not new.removed;
  delta       integer := (case when is_visible then 1 else 0 end) - (case when was_visible then 1 else 0 end);
  target      uuid := coalesce(new.post_id, old.post_id);
begin
  if delta <> 0 then
    update public.community_posts
       set comment_count = greatest(0, comment_count + delta)
     where id = target;
  end if;
  return null;
end;
$$;

drop trigger if exists community_comments_count on public.community_comments;
create trigger community_comments_count
  after insert or update of hidden, removed or delete on public.community_comments
  for each row execute function public.community_refresh_comment_count();

create or replace function public.recipe_refresh_save_count() returns trigger
language plpgsql set search_path = public as $$
declare
  delta integer := case when tg_op = 'INSERT' then 1 when tg_op = 'DELETE' then -1 else 0 end;
  t_type text := coalesce(new.target_type, old.target_type);
  t_id   uuid := coalesce(new.target_id, old.target_id);
begin
  if delta = 0 then
    return null;
  end if;
  if t_type = 'post' then
    update public.recipe_posts
       set save_count = greatest(0, save_count + delta)
     where id = t_id;
  else
    update public.recipe_index
       set save_count = greatest(0, save_count + delta)
     where id = t_id;
  end if;
  return null;
end;
$$;

drop trigger if exists recipe_saves_count on public.recipe_saves;
create trigger recipe_saves_count
  after insert or delete on public.recipe_saves
  for each row execute function public.recipe_refresh_save_count();

create or replace function public.recipe_refresh_comment_count() returns trigger
language plpgsql set search_path = public as $$
declare
  was_visible boolean := tg_op in ('UPDATE', 'DELETE') and not old.hidden and not old.removed;
  is_visible  boolean := tg_op in ('INSERT', 'UPDATE') and not new.hidden and not new.removed;
  delta       integer := (case when is_visible then 1 else 0 end) - (case when was_visible then 1 else 0 end);
  target      uuid := coalesce(new.post_id, old.post_id);
begin
  if delta <> 0 then
    update public.recipe_posts
       set comment_count = greatest(0, comment_count + delta)
     where id = target;
  end if;
  return null;
end;
$$;

drop trigger if exists recipe_comments_count on public.recipe_comments;
create trigger recipe_comments_count
  after insert or update of hidden, removed or delete on public.recipe_comments
  for each row execute function public.recipe_refresh_comment_count();

create or replace function public.recipe_refresh_remix_count() returns trigger
language plpgsql set search_path = public as $$
declare
  was_visible boolean := tg_op in ('UPDATE', 'DELETE') and old.remix_of is not null and not old.hidden and not old.removed;
  is_visible  boolean := tg_op in ('INSERT', 'UPDATE') and new.remix_of is not null and not new.hidden and not new.removed;
begin
  if tg_op = 'UPDATE' and old.remix_of is distinct from new.remix_of then
    if was_visible then
      update public.recipe_posts
         set remix_count = greatest(0, remix_count - 1)
       where id = old.remix_of;
    end if;
    if is_visible then
      update public.recipe_posts
         set remix_count = remix_count + 1
       where id = new.remix_of;
    end if;
  else
    declare
      delta  integer := (case when is_visible then 1 else 0 end) - (case when was_visible then 1 else 0 end);
      parent uuid := coalesce(new.remix_of, old.remix_of);
    begin
      if delta <> 0 and parent is not null then
        update public.recipe_posts
           set remix_count = greatest(0, remix_count + delta)
         where id = parent;
      end if;
    end;
  end if;
  return null;
end;
$$;

drop trigger if exists recipe_posts_remix_count on public.recipe_posts;
create trigger recipe_posts_remix_count
  after insert or update of hidden, removed, remix_of or delete on public.recipe_posts
  for each row execute function public.recipe_refresh_remix_count();

-- Atomic report increment: ignores 'blocked' signals, locks target row on UPDATE
-- and increments report_count + evaluates >= 3 threshold atomically.
create or replace function public.community_apply_report() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.reason = 'blocked' then
    return null;
  end if;

  if new.target_type = 'post' then
    update public.community_posts
       set report_count = report_count + 1,
           hidden = hidden or (report_count + 1) >= 3
     where id = new.target_id;
  elsif new.target_type = 'comment' then
    update public.community_comments
       set report_count = report_count + 1,
           hidden = hidden or (report_count + 1) >= 3
     where id = new.target_id;
  elsif new.target_type = 'recipe_post' then
    update public.recipe_posts
       set report_count = report_count + 1,
           hidden = hidden or (report_count + 1) >= 3
     where id = new.target_id;
  elsif new.target_type = 'recipe_comment' then
    update public.recipe_comments
       set report_count = report_count + 1,
           hidden = hidden or (report_count + 1) >= 3
     where id = new.target_id;
  elsif new.target_type = 'recipe_index' then
    update public.recipe_index
       set report_count = report_count + 1,
           hidden = hidden or (report_count + 1) >= 3
     where id = new.target_id;
  end if;
  return null;
end;
$$;

drop trigger if exists community_reports_apply on public.community_reports;
create trigger community_reports_apply
  after insert on public.community_reports
  for each row execute function public.community_apply_report();

-- ===========================================================================
-- 4. Atomic Postgres RPCs (service_role only)
-- ===========================================================================

-- Single-transaction RevenueCat event recording + conditional subscription upsert.
-- Returns 'duplicate', 'applied', or 'superseded'.
create or replace function public.process_revenuecat_event(
  p_event_id text,
  p_event_type text,
  p_app_user_id text,
  p_payload jsonb,
  p_user_id uuid,
  p_status text,
  p_product_id text,
  p_store text,
  p_expires_at timestamptz,
  p_last_event_ms bigint,
  p_entitlement_id text default null,
  p_period_type text default null,
  p_will_renew boolean default false
) returns text
language plpgsql
set search_path = public
as $$
begin
  insert into public.revenuecat_events (id, type, app_user_id, event_timestamp_ms, payload)
  values (p_event_id, p_event_type, p_app_user_id, p_last_event_ms, p_payload)
  on conflict (id) do nothing;

  if not found then
    return 'duplicate';
  end if;

  if p_user_id is null then
    return 'applied';
  end if;

  insert into public.subscriptions (
    user_id,
    plan,
    entitlement_id,
    store,
    product_id,
    period_type,
    expires_at,
    will_renew,
    last_event_ms,
    last_event_type,
    updated_at
  )
  values (
    p_user_id,
    p_status,
    p_entitlement_id,
    p_store,
    p_product_id,
    p_period_type,
    p_expires_at,
    p_will_renew,
    p_last_event_ms,
    p_event_type,
    now()
  )
  on conflict (user_id) do update
    set plan = excluded.plan,
        entitlement_id = coalesce(excluded.entitlement_id, subscriptions.entitlement_id),
        store = coalesce(excluded.store, subscriptions.store),
        product_id = coalesce(excluded.product_id, subscriptions.product_id),
        period_type = coalesce(excluded.period_type, subscriptions.period_type),
        expires_at = excluded.expires_at,
        will_renew = excluded.will_renew,
        last_event_ms = excluded.last_event_ms,
        last_event_type = excluded.last_event_type,
        updated_at = now()
  where subscriptions.last_event_ms <= excluded.last_event_ms;

  if found then
    return 'applied';
  end if;

  return 'superseded';
end;
$$;

revoke all on function public.process_revenuecat_event(
  text, text, text, jsonb, uuid, text, text, text, timestamptz, bigint, text, text, boolean
) from public, anon, authenticated;
grant execute on function public.process_revenuecat_event(
  text, text, text, jsonb, uuid, text, text, text, timestamptz, bigint, text, text, boolean
) to service_role;

-- Grouped Ideas Board counts without fetching every row over PostgREST.
create or replace function public.community_board_counts(
  p_excluded_authors text[] default '{}'
) returns table(status text, total bigint, community bigint)
language sql
stable
set search_path = public
as $$
  select p.status,
         count(*)::bigint as total,
         count(*) filter (where p.author_hash <> 'morsel-team')::bigint as community
    from public.community_posts p
   where p.status in ('open', 'planned', 'in_progress', 'shipped')
     and not p.hidden
     and (coalesce(array_length(p_excluded_authors, 1), 0) = 0
          or not (p.author_hash = any(p_excluded_authors)))
   group by p.status;
$$;

revoke all on function public.community_board_counts(text[]) from public, anon, authenticated;
grant execute on function public.community_board_counts(text[]) to service_role;

-- Atomic device -> account block claim (no read-then-delete race, no 1000-row cap).
create or replace function public.claim_community_blocks(
  p_blocker_hash text,
  p_user_id uuid
) returns integer
language sql
set search_path = public
as $$
  with moved as (
    delete from public.community_blocks
     where blocker_hash = p_blocker_hash
    returning blocked_hash, blocked_name, created_at
  ),
  inserted as (
    insert into public.community_account_blocks (user_id, blocked_hash, blocked_name, created_at)
    select p_user_id, blocked_hash, blocked_name, created_at
      from moved
    on conflict (user_id, blocked_hash) do nothing
  )
  select count(*)::integer from moved;
$$;

revoke all on function public.claim_community_blocks(text, uuid) from public, anon, authenticated;
grant execute on function public.claim_community_blocks(text, uuid) to service_role;

-- Scheduled cleanup helper for old cloud-sync tombstones.
create or replace function public.prune_sync_tombstones(
  p_retention_days integer default 90
) returns bigint
language plpgsql
set search_path = public
as $$
declare
  cutoff timestamptz := now() - make_interval(days => greatest(1, p_retention_days));
  n_recipes bigint := 0;
  n_folders bigint := 0;
  n_links   bigint := 0;
begin
  delete from public.synced_recipes
   where deleted_at is not null and updated_at < cutoff;
  get diagnostics n_recipes = row_count;

  delete from public.synced_folders
   where deleted_at is not null and updated_at < cutoff;
  get diagnostics n_folders = row_count;

  delete from public.synced_recipe_folders
   where deleted_at is not null and updated_at < cutoff;
  get diagnostics n_links = row_count;

  return n_recipes + n_folders + n_links;
end;
$$;

revoke all on function public.prune_sync_tombstones(integer) from public, anon, authenticated;
grant execute on function public.prune_sync_tombstones(integer) to service_role;

-- ===========================================================================
-- 5. Per-user live row soft cap in sync_guard()
-- ===========================================================================

create or replace function public.sync_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  live_limit integer;
  over_cap boolean := false;
begin
  if tg_op = 'INSERT' and new.deleted_at is null then
    if tg_table_name = 'synced_recipes' then
      live_limit := 10000;
      select exists (
        select 1 from public.synced_recipes
         where user_id = new.user_id and deleted_at is null
         offset (live_limit - 1) limit 1
      ) into over_cap;
    elsif tg_table_name = 'synced_folders' then
      live_limit := 1000;
      select exists (
        select 1 from public.synced_folders
         where user_id = new.user_id and deleted_at is null
         offset (live_limit - 1) limit 1
      ) into over_cap;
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
