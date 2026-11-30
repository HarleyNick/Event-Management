-- Auth hardening: server-owned profiles and roles, row level security, admin MFA,
-- and optional per-account lockout.
-- Passwords are NOT stored here: Supabase Auth hashes them (bcrypt, per-user salt).

-- 1. PROFILES -----------------------------------------------------------------
create table if not exists public.profiles (
  id             uuid primary key references auth.users(id) on delete cascade,
  email          text not null,
  name           text not null default '',
  team           text not null default '',
  job            text not null default '',
  org            text not null default '',
  about          text not null default '' check (char_length(about) <= 300),
  skills         jsonb not null default '[]'::jsonb,
  links          jsonb not null default '{}'::jsonb,
  role           text not null default 'attendee'
                   check (role in ('attendee','team','mentor','judge','superadmin')),
  requested_role text
                   check (requested_role in ('attendee','team','mentor','judge','superadmin')),
  created_at     timestamptz not null default now()
);

-- 2. NEW USER TRIGGER -----------------------------------------------------------
-- The browser can send ANY metadata, so the role is decided here, never by the client.
-- Self-service roles: attendee, team. Mentor / judge / super admin are only REQUESTED
-- and must be approved by a super admin with set_user_role().
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  meta    jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  req     text  := lower(coalesce(meta->>'requested_role', 'attendee'));
  granted text;
begin
  if req not in ('attendee','team','mentor','judge','superadmin') then req := 'attendee'; end if;
  granted := case when req = 'team' then 'team' else 'attendee' end;

  insert into public.profiles (id, email, name, team, job, org, about, skills, links, role, requested_role)
  values (
    new.id,
    lower(new.email),
    left(coalesce(meta->>'name',''), 120),
    left(coalesce(meta->>'team',''), 120),
    left(coalesce(meta->>'job',''), 120),
    left(coalesce(meta->>'org',''), 120),
    left(coalesce(meta->>'about',''), 300),
    case when jsonb_typeof(meta->'skills') = 'array' and jsonb_array_length(meta->'skills') <= 15
         then meta->'skills' else '[]'::jsonb end,
    case when jsonb_typeof(meta->'links') = 'object' then meta->'links' else '{}'::jsonb end,
    granted,
    case when req = granted then null else req end
  );
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

revoke execute on function public.handle_new_user() from public, anon, authenticated;

-- 3. ADMIN CHECK (requires MFA) ---------------------------------------------------
-- A super admin only counts as one when the session is aal2 (password + authenticator code).
create or replace function public.is_superadmin()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select p.role = 'superadmin' from public.profiles p where p.id = auth.uid()), false)
     and coalesce(auth.jwt() ->> 'aal', '') = 'aal2';
$$;
grant execute on function public.is_superadmin() to authenticated;

-- 4. ROW LEVEL SECURITY -----------------------------------------------------------
alter table public.profiles enable row level security;

drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles
  for select to authenticated using (id = (select auth.uid()));

drop policy if exists "super admin reads all profiles" on public.profiles;
create policy "super admin reads all profiles" on public.profiles
  for select to authenticated using (public.is_superadmin());

-- Mentors and teams are listed for the Mentor hub / Team Directory. Judges are not.
drop policy if exists "directory of mentors and teams" on public.profiles;
create policy "directory of mentors and teams" on public.profiles
  for select to authenticated using (role in ('mentor','team'));

drop policy if exists "update own profile" on public.profiles;
create policy "update own profile" on public.profiles
  for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- No insert/delete policies: only the trigger creates profiles.
-- Column grants: a user can edit their own details but NEVER role, requested_role or email.
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (name, team, job, org, about, skills, links) on public.profiles to authenticated;

-- 5. ROLE APPROVAL (the only way a role changes) ----------------------------------
create or replace function public.set_user_role(target uuid, new_role text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_superadmin() then raise exception 'not allowed'; end if;
  if new_role not in ('attendee','team','mentor','judge','superadmin') then
    raise exception 'unknown role';
  end if;
  update public.profiles set role = new_role, requested_role = null where id = target;
end $$;
revoke execute on function public.set_user_role(uuid, text) from public, anon;
grant execute on function public.set_user_role(uuid, text) to authenticated;

-- FIRST SUPER ADMIN: create the account normally, verify the email, then run ONCE in the
-- SQL editor (as postgres), replacing the address:
--   update public.profiles set role = 'superadmin', requested_role = null
--   where email = 'you@example.com';
-- Sign in once: the page will make you enrol an authenticator app.

-- 6. OPTIONAL LOCKOUT after 5 wrong passwords (15 minutes) ------------------------
-- Needs Dashboard > Authentication > Hooks > "Password verification attempt" pointed at
-- public.hook_password_verification_attempt (availability depends on your plan).
create table if not exists public.login_failures (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  attempts     int not null default 0,
  last_attempt timestamptz not null default now(),
  locked_until timestamptz
);
revoke all on public.login_failures from public, anon, authenticated;
grant all on public.login_failures to supabase_auth_admin;

create or replace function public.hook_password_verification_attempt(event jsonb)
returns jsonb language plpgsql as $$
declare
  uid uuid := (event->>'user_id')::uuid;
  rec public.login_failures%rowtype;
  n   int;
begin
  select * into rec from public.login_failures where user_id = uid;

  -- Same text as a normal failure so a lockout does not reveal that the account exists.
  if rec.locked_until is not null and rec.locked_until > now() then
    return jsonb_build_object('decision', 'reject', 'message', 'Invalid login credentials');
  end if;

  if (event->>'valid')::boolean then
    delete from public.login_failures where user_id = uid;
    return jsonb_build_object('decision', 'continue');
  end if;

  n := case when rec.user_id is null or rec.last_attempt < now() - interval '15 minutes'
            then 1 else rec.attempts + 1 end;
  insert into public.login_failures (user_id, attempts, last_attempt, locked_until)
  values (uid, n, now(), case when n >= 5 then now() + interval '15 minutes' end)
  on conflict (user_id) do update
    set attempts = excluded.attempts,
        last_attempt = excluded.last_attempt,
        locked_until = excluded.locked_until;
  return jsonb_build_object('decision', 'continue');
end $$;

grant execute on function public.hook_password_verification_attempt(jsonb) to supabase_auth_admin;
revoke execute on function public.hook_password_verification_attempt(jsonb) from public, anon, authenticated;

-- 7. PROFILE HARDENING AND SAFE DIRECTORY --------------------------------------
-- Team accounts are requested and must be approved, just like mentor and judge roles.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  meta    jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  req     text  := lower(coalesce(meta->>'requested_role', 'attendee'));
  granted text;
begin
  if req not in ('attendee','team','mentor','judge','superadmin') then req := 'attendee'; end if;
  granted := case when req = 'team' then 'attendee' else 'attendee' end;

  insert into public.profiles (id, email, name, team, job, org, about, skills, links, role, requested_role)
  values (
    new.id,
    lower(new.email),
    left(coalesce(meta->>'name',''), 120),
    left(coalesce(meta->>'team',''), 120),
    left(coalesce(meta->>'job',''), 120),
    left(coalesce(meta->>'org',''), 120),
    left(coalesce(meta->>'about',''), 300),
    case when jsonb_typeof(meta->'skills') = 'array' and jsonb_array_length(meta->'skills') <= 15
         then meta->'skills' else '[]'::jsonb end,
    case when jsonb_typeof(meta->'links') = 'object' then meta->'links' else '{}'::jsonb end,
    granted,
    case when req = granted then null else req end
  );
  return new;
end $$;

-- Validate profile updates and reject unsafe links or oversized values.
create or replace function public.validate_profile_update()
returns trigger language plpgsql set search_path = '' as $$
declare
  link_key text;
  link_value text;
begin
  if char_length(new.name) > 120 or char_length(new.team) > 120
     or char_length(new.job) > 120 or char_length(new.org) > 120
     or char_length(new.about) > 300 then
    raise exception 'profile field too long';
  end if;
  if jsonb_typeof(new.skills) <> 'array' or jsonb_array_length(new.skills) > 15 then
    raise exception 'invalid skills';
  end if;
  if jsonb_typeof(new.links) <> 'object' then
    raise exception 'invalid links';
  end if;
  for link_key, link_value in
    select key, value #>> '{}' from jsonb_each(new.links)
  loop
    if link_key not in ('linkedin','facebook','github','website') then
      raise exception 'unknown link';
    end if;
    if link_value !~* '^https://[^[:space:]]+$' then
      raise exception 'only HTTPS links are allowed';
    end if;
  end loop;
  return new;
end $$;

drop trigger if exists validate_profile_update on public.profiles;
create trigger validate_profile_update
  before insert or update on public.profiles
  for each row execute function public.validate_profile_update();

drop view if exists public.directory_profiles;
create view public.directory_profiles
with (security_invoker = true) as
  select id, name, job, org, about, skills, role
  from public.profiles
  where role in ('mentor','team');
grant select on public.directory_profiles to authenticated;

revoke update (name, team, email, role, requested_role) on public.profiles from authenticated;
grant update (job, org, about, skills, links) on public.profiles to authenticated;

-- 8. LOGIN FAILURE HARDENING ---------------------------------------------------
alter table public.login_failures enable row level security;

create or replace function public.hook_password_verification_attempt(event jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (event->>'user_id')::uuid;
  rec public.login_failures%rowtype;
  n   int;
begin
  select * into rec from public.login_failures where user_id = uid;

  if rec.locked_until is not null and rec.locked_until > now() then
    return jsonb_build_object('decision', 'reject', 'message', 'Invalid login credentials');
  end if;

  if (event->>'valid')::boolean then
    delete from public.login_failures where user_id = uid;
    return jsonb_build_object('decision', 'continue');
  end if;

  n := case when rec.user_id is null or rec.last_attempt < now() - interval '15 minutes'
            then 1 else rec.attempts + 1 end;
  insert into public.login_failures (user_id, attempts, last_attempt, locked_until)
  values (uid, n, now(), case when n >= 5 then now() + interval '15 minutes' end)
  on conflict (user_id) do update
    set attempts = excluded.attempts,
        last_attempt = excluded.last_attempt,
        locked_until = excluded.locked_until;
  return jsonb_build_object('decision', 'continue');
end $$;

revoke execute on function public.hook_password_verification_attempt(jsonb) from public, anon, authenticated;
grant execute on function public.hook_password_verification_attempt(jsonb) to supabase_auth_admin;

-- 9. SECURITY AUDIT LOG ---------------------------------------------------------
create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references auth.users(id),
  action text not null,
  target_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.audit_log enable row level security;
create policy "super admins read audit log" on public.audit_log
  for select to authenticated using (public.is_superadmin());
revoke all on public.audit_log from public, anon, authenticated;
grant select on public.audit_log to authenticated;

create or replace function public.log_role_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.role is distinct from new.role then
    insert into public.audit_log(actor_id, action, target_id, details)
    values (auth.uid(), 'role_changed', new.id,
            jsonb_build_object('old_role', old.role, 'new_role', new.role));
  end if;
  return new;
end $$;

drop trigger if exists audit_profile_role_change on public.profiles;
create trigger audit_profile_role_change
  after update of role, requested_role on public.profiles
  for each row execute function public.log_role_change();

-- 10. SERVER-OWNED APPLICATION DATA --------------------------------------------
create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) <= 160),
  starts_at timestamptz,
  ends_at timestamptz,
  freeze_at timestamptz,
  payload jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.events enable row level security;
create policy "authenticated read events" on public.events
  for select to authenticated using (true);
create policy "super admins manage events" on public.events
  for all to authenticated using (public.is_superadmin())
  with check (public.is_superadmin());
revoke all on public.events from public, anon, authenticated;
grant select on public.events to authenticated;
grant insert, update, delete on public.events to authenticated;

create table if not exists public.notices (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) <= 160),
  body text not null check (char_length(body) <= 2000),
  is_private boolean not null default false,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);
alter table public.notices enable row level security;
create policy "read public notices" on public.notices
  for select to authenticated using (is_private = false);
create policy "super admins read private notices" on public.notices
  for select to authenticated using (public.is_superadmin());
create policy "super admins manage notices" on public.notices
  for all to authenticated using (public.is_superadmin())
  with check (public.is_superadmin());
revoke all on public.notices from public, anon, authenticated;
grant select, insert, update, delete on public.notices to authenticated;

create table if not exists public.judging_scores (
  id uuid primary key default gen_random_uuid(),
  judge_id uuid not null references auth.users(id) on delete cascade,
  team_id uuid not null,
  event_id uuid references public.events(id) on delete cascade,
  score jsonb not null,
  created_at timestamptz not null default now(),
  unique (judge_id, team_id, event_id)
);
alter table public.judging_scores enable row level security;
create policy "judge reads own scores" on public.judging_scores
  for select to authenticated using (judge_id = auth.uid());
create policy "judge inserts own scores" on public.judging_scores
  for insert to authenticated
  with check (judge_id = auth.uid()
    and exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'judge')
    and coalesce(auth.jwt() ->> 'aal', '') = 'aal2');
create policy "super admins read judging scores" on public.judging_scores
  for select to authenticated using (public.is_superadmin());
revoke all on public.judging_scores from public, anon, authenticated;
grant select, insert on public.judging_scores to authenticated;

create table if not exists public.qa_questions (
  id uuid primary key default gen_random_uuid(),
  event_id uuid references public.events(id) on delete cascade,
  author_id uuid not null references auth.users(id) on delete cascade,
  text text not null check (char_length(text) between 1 and 1000),
  pinned boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.qa_questions enable row level security;
create policy "authenticated read qa" on public.qa_questions
  for select to authenticated using (true);
create policy "authenticated post qa" on public.qa_questions
  for insert to authenticated with check (author_id = auth.uid());
create policy "super admins manage qa" on public.qa_questions
  for update, delete to authenticated using (public.is_superadmin())
  with check (public.is_superadmin());
revoke all on public.qa_questions from public, anon, authenticated;
grant select, insert on public.qa_questions to authenticated;

create table if not exists public.qa_votes (
  question_id uuid not null references public.qa_questions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (question_id, user_id)
);
alter table public.qa_votes enable row level security;
create policy "authenticated read qa votes" on public.qa_votes
  for select to authenticated using (true);
create policy "authenticated one qa vote" on public.qa_votes
  for insert to authenticated with check (user_id = auth.uid());
revoke all on public.qa_votes from public, anon, authenticated;
grant select, insert on public.qa_votes to authenticated;
