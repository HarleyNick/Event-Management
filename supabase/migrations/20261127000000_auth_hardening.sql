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
