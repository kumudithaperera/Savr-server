-- Morsel: (re)create the App Review demo user in one repeatable step.
--
-- MORSE-128. Apple's reply promises a demo login (docs/publishing.md, "Guideline
-- 2.1 (App Completeness) reply" -> item 3, and the pre-send check list). The
-- project has mailer_autoconfirm off, so a user created in Dashboard ->
-- Authentication -> Users only works if "Auto Confirm User" was ticked - miss
-- the tick and the reviewer gets a sign-in form that cannot succeed. This
-- script makes the creation repeatable and cannot forget the confirmation.
--
-- Run this in the Supabase SQL editor on the PRODUCTION project (the one the
-- app and the backend actually use). The editor connects as `postgres`, which
-- is the only role with a grant on auth.users (see 002_test_plus_account.sql
-- for the role-layout details), so no role switch is needed here.
--
-- BEFORE RUNNING:
--   1. Edit the two values in the EDIT block below. The password never lives in
--      this file or anywhere else in git - type it here at run time, then put
--      the same pair in App Store Connect -> App Review Information ->
--      Sign-in required.
--   2. If `crypt` is undefined, enable the pgcrypto extension first
--      (Dashboard -> Database -> Extensions); it is on by default on Supabase.
--
-- The script is idempotent: re-running it replaces the previous demo user
-- (deletes the auth row first; sessions and refresh tokens go with it via
-- cascade, which is what you want - a stale session must not survive a
-- password change). Recipes the demo user saved under its old id stay orphaned
-- rather than breaking anything, and the demo user starts from a clean shelf
-- anyway.
--
-- The demo user is deliberately NOT Plus (no public.subscriptions row). The
-- reviewer checks Plus by purchasing through the sandbox; if you ever want a
-- signed-in Plus tester without a purchase, run 002_test_plus_account.sql
-- against this email afterwards.
--
-- AFTER THE APP IS APPROVED: change the password or delete the user. The tester
-- login form ships in the App Store build, so those credentials are the keys to
-- a sign-in path every user can see (docs/publishing.md, pre-send checks).

begin;

do $$
declare
  -- -------------------------------------------------------------------------
  -- EDIT THIS: the login you will also paste into App Review Information.
  -- Email must be deliverable-shaped; the password at least 8 characters.
  -- -------------------------------------------------------------------------
  demo_email    text := 'appreview+demo@example.com'; -- EDIT
  demo_password text := 'EDIT-ME-BEFORE-RUNNING';     -- EDIT
  demo_id uuid;
begin
  -- Replace any earlier demo user so a re-run always ends in one known row.
  select id into demo_id from auth.users where email = demo_email;
  if demo_id is not null then
    delete from auth.identities where user_id = demo_id;
    delete from auth.users where id = demo_id;
  end if;

  demo_id := gen_random_uuid();

  insert into auth.users (
    instance_id,
    id,
    aud,
    role,
    email,
    encrypted_password,
    -- email_confirmed_at is the Auto Confirm tick: set here so the
    -- mailer_autoconfirm = false setting cannot block the first sign-in.
    email_confirmed_at,
    raw_app_meta_data,
    raw_user_meta_data,
    created_at,
    updated_at,
    confirmation_token,
    recovery_token,
    email_change,
    email_change_token_new
  ) values (
    '00000000-0000-0000-0000-000000000000',
    demo_id,
    'authenticated',
    'authenticated',
    demo_email,
    extensions.crypt(demo_password, extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}',
    '{}',
    now(),
    now(),
    '',
    '',
    '',
    ''
  );

  -- GoTrue expects the identity row to match what a normal email signup
  -- writes; without it some auth flows report the user as having no provider.
  insert into auth.identities (
    provider,
    provider_id,
    user_id,
    identity_data,
    last_sign_in_at,
    created_at,
    updated_at
  ) values (
    'email',
    demo_id::text,
    demo_id,
    jsonb_build_object('sub', demo_id::text, 'email', demo_email, 'email_verified', true),
    now(),
    now(),
    now()
  );

  raise notice 'Demo review user ready: %', demo_email;
end $$;

commit;

-- ---------------------------------------------------------------------------
-- Verify, in order:
-- ---------------------------------------------------------------------------
-- 1. select email, email_confirmed_at is not null as confirmed
--      from auth.users where email = '<demo email>';
--   -> one row, confirmed = t.
--
-- 2. Sign in on the TestFlight build: Profile -> Account -> the flask icon,
--    enter the demo pair. First sign-in only counts on a build made after
--    commit 21e181c (26 Oct 2026), which is the auth state App Review gets -
--    earlier builds hid the wrong things.
--
-- 3. Put the same pair in App Review Information -> Sign-in required, matching
--    what the 2.1 reply's item 3 promises.
--
-- 4. After approval: Dashboard -> Authentication -> Users, delete the demo
--    user (or run a password change through the same editor).
