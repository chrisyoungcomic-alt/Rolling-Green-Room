-- The Rolling Green Room — Supabase schema for the $0 beta.
-- Run this once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run: tables use IF NOT EXISTS and policies are dropped/recreated.
--
-- Privacy rules baked in:
--   * Location is opt-in only, area-level (coords rounded to 2 decimals),
--     and expires with the status. A CHECK forbids location fields when
--     location_opt_in is false.
--   * Phone numbers live in private_contacts and are readable only by the
--     owner, or by a comic with an ACCEPTED call request between them.
--   * Sponsors/deals are readable by everyone but writable only from the
--     Supabase dashboard (no insert/update policy for app users).
--   * Tip pledges record intent only — no payment data anywhere.

create extension if not exists pgcrypto;

-- ---------- tables ----------

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 60),
  home_city text,
  bio text check (char_length(bio) <= 500),
  avatar_url text,
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.private_contacts (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  phone text not null check (char_length(phone) between 7 and 30),
  updated_at timestamptz not null default now()
);

create table if not exists public.statuses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.profiles (id) on delete cascade,
  kind text not null check (kind in ('driving', 'traveling')),
  route_from text check (char_length(route_from) <= 80),
  route_to text check (char_length(route_to) <= 80),
  note text check (char_length(note) <= 160),
  open_to_meet boolean not null default true,
  wants_chat boolean not null default true,
  wants_talk boolean not null default false,
  location_opt_in boolean not null default false,
  area_label text check (char_length(area_label) <= 80),
  lat_rounded numeric(5, 2) check (lat_rounded between -90 and 90),
  lng_rounded numeric(6, 2) check (lng_rounded between -180 and 180),
  location_expires_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- No location data may exist unless the comic opted in.
  constraint statuses_location_requires_opt_in check (
    location_opt_in
    or (area_label is null and lat_rounded is null
        and lng_rounded is null and location_expires_at is null)
  )
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles (id) on delete cascade,
  recipient_id uuid references public.profiles (id) on delete cascade, -- null = lobby
  body text not null check (char_length(body) between 1 and 1000),
  created_at timestamptz not null default now(),
  constraint messages_not_to_self check (recipient_id is null or recipient_id <> sender_id)
);

create table if not exists public.travel_tips (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null references public.profiles (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 100),
  body text not null check (char_length(body) between 1 and 1000),
  city text check (char_length(city) <= 60),
  state text check (char_length(state) <= 30),
  category text not null default 'Other',
  created_at timestamptz not null default now()
);

create table if not exists public.call_requests (
  id uuid primary key default gen_random_uuid(),
  requester_id uuid not null references public.profiles (id) on delete cascade,
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'cancelled')),
  message text check (char_length(message) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint call_requests_not_to_self check (requester_id <> recipient_id)
);

-- Tip jar placeholder: records a pledge only. No card/payment fields, ever,
-- until a real payment provider (e.g. Stripe) is connected later.
create table if not exists public.tip_pledges (
  id uuid primary key default gen_random_uuid(),
  from_user_id uuid not null references public.profiles (id) on delete cascade,
  to_user_id uuid references public.profiles (id) on delete set null, -- null = support the app
  amount_cents integer not null check (amount_cents between 100 and 50000),
  note text check (char_length(note) <= 160),
  status text not null default 'pledged_no_payment'
    check (status in ('pledged_no_payment', 'paid', 'cancelled')),
  created_at timestamptz not null default now()
);

create table if not exists public.sponsors (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  tagline text,
  url text,
  logo_url text,
  active boolean not null default false,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.local_deals (
  id uuid primary key default gen_random_uuid(),
  business_name text not null,
  city text,
  state text,
  offer_text text not null,
  url text,
  active boolean not null default false,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.profiles (id) on delete cascade,
  reported_user_id uuid not null references public.profiles (id) on delete cascade,
  message_id uuid references public.messages (id) on delete set null,
  reason text not null check (char_length(reason) between 1 and 60),
  details text check (char_length(details) <= 1000),
  status text not null default 'open' check (status in ('open', 'reviewed', 'closed')),
  created_at timestamptz not null default now()
);

create table if not exists public.blocks (
  blocker_id uuid not null references public.profiles (id) on delete cascade,
  blocked_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  constraint blocks_not_self check (blocker_id <> blocked_id)
);

create index if not exists statuses_expires_idx on public.statuses (expires_at);
create index if not exists messages_created_idx on public.messages (created_at);
create index if not exists messages_dm_idx on public.messages (sender_id, recipient_id, created_at);
create index if not exists travel_tips_created_idx on public.travel_tips (created_at desc);
create index if not exists call_requests_recipient_idx on public.call_requests (recipient_id, status);

-- ---------- helpers / triggers ----------

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_updated_at on public.profiles;
create trigger profiles_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();
drop trigger if exists statuses_updated_at on public.statuses;
create trigger statuses_updated_at before update on public.statuses
  for each row execute function public.set_updated_at();
drop trigger if exists call_requests_updated_at on public.call_requests;
create trigger call_requests_updated_at before update on public.call_requests
  for each row execute function public.set_updated_at();
drop trigger if exists private_contacts_updated_at on public.private_contacts;
create trigger private_contacts_updated_at before update on public.private_contacts
  for each row execute function public.set_updated_at();

-- Only the dashboard/service role may flip is_admin; app users cannot.
create or replace function public.guard_is_admin()
returns trigger language plpgsql as $$
begin
  if new.is_admin is distinct from old.is_admin
     and coalesce(auth.role(), '') <> 'service_role' then
    new.is_admin = old.is_admin;
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_guard_admin on public.profiles;
create trigger profiles_guard_admin before update on public.profiles
  for each row execute function public.guard_is_admin();

-- Call-request parties are immutable; only status may change, and only
-- pending -> accepted/declined (recipient) or pending -> cancelled (requester).
create or replace function public.guard_call_request()
returns trigger language plpgsql as $$
begin
  if new.requester_id is distinct from old.requester_id
     or new.recipient_id is distinct from old.recipient_id then
    raise exception 'call request parties cannot change';
  end if;
  if old.status <> 'pending' and new.status is distinct from old.status then
    raise exception 'call request already decided';
  end if;
  if new.status in ('accepted', 'declined') and auth.uid() <> old.recipient_id then
    raise exception 'only the recipient can accept or decline';
  end if;
  if new.status = 'cancelled' and auth.uid() <> old.requester_id then
    raise exception 'only the requester can cancel';
  end if;
  return new;
end;
$$;
drop trigger if exists call_requests_guard on public.call_requests;
create trigger call_requests_guard before update on public.call_requests
  for each row execute function public.guard_call_request();

-- Auto-create a profile when someone signs up.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data ->> 'display_name', ''),
             split_part(new.email, '@', 1))
  )
  on conflict (id) do nothing;
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- row level security ----------

alter table public.profiles enable row level security;
alter table public.private_contacts enable row level security;
alter table public.statuses enable row level security;
alter table public.messages enable row level security;
alter table public.travel_tips enable row level security;
alter table public.call_requests enable row level security;
alter table public.tip_pledges enable row level security;
alter table public.sponsors enable row level security;
alter table public.local_deals enable row level security;
alter table public.reports enable row level security;
alter table public.blocks enable row level security;

-- profiles: signed-in comics can see each other; you edit only your own.
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles
  for select to authenticated using (true);
drop policy if exists profiles_insert_own on public.profiles;
create policy profiles_insert_own on public.profiles
  for insert to authenticated with check (id = auth.uid());
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- private_contacts: owner always; the other comic only after an accepted
-- call request exists between the two of you.
drop policy if exists private_contacts_select on public.private_contacts;
create policy private_contacts_select on public.private_contacts
  for select to authenticated using (
    user_id = auth.uid()
    or exists (
      select 1 from public.call_requests cr
      where cr.status = 'accepted'
        and ((cr.requester_id = auth.uid() and cr.recipient_id = user_id)
          or (cr.recipient_id = auth.uid() and cr.requester_id = user_id))
    )
  );
drop policy if exists private_contacts_write_own on public.private_contacts;
create policy private_contacts_write_own on public.private_contacts
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- statuses: live (unexpired) statuses visible to signed-in comics.
drop policy if exists statuses_select_live on public.statuses;
create policy statuses_select_live on public.statuses
  for select to authenticated using (expires_at > now() or user_id = auth.uid());
drop policy if exists statuses_write_own on public.statuses;
create policy statuses_write_own on public.statuses
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- messages: lobby is visible to signed-in comics; DMs only to the two parties.
drop policy if exists messages_select on public.messages;
create policy messages_select on public.messages
  for select to authenticated using (
    recipient_id is null or sender_id = auth.uid() or recipient_id = auth.uid()
  );
drop policy if exists messages_insert_own on public.messages;
create policy messages_insert_own on public.messages
  for insert to authenticated with check (sender_id = auth.uid());
drop policy if exists messages_delete_own on public.messages;
create policy messages_delete_own on public.messages
  for delete to authenticated using (sender_id = auth.uid());

-- travel tips: readable by signed-in comics; author manages their own.
drop policy if exists travel_tips_select on public.travel_tips;
create policy travel_tips_select on public.travel_tips
  for select to authenticated using (true);
drop policy if exists travel_tips_write_own on public.travel_tips;
create policy travel_tips_write_own on public.travel_tips
  for all to authenticated
  using (author_id = auth.uid()) with check (author_id = auth.uid());

-- call requests: only the two parties; requester creates; either party can
-- update (recipient accepts/declines, requester cancels).
drop policy if exists call_requests_select on public.call_requests;
create policy call_requests_select on public.call_requests
  for select to authenticated
  using (requester_id = auth.uid() or recipient_id = auth.uid());
drop policy if exists call_requests_insert on public.call_requests;
create policy call_requests_insert on public.call_requests
  for insert to authenticated with check (requester_id = auth.uid());
drop policy if exists call_requests_update on public.call_requests;
create policy call_requests_update on public.call_requests
  for update to authenticated
  using (requester_id = auth.uid() or recipient_id = auth.uid())
  with check (requester_id = auth.uid() or recipient_id = auth.uid());

-- tip pledges: you see pledges you made or received; you create your own.
drop policy if exists tip_pledges_select on public.tip_pledges;
create policy tip_pledges_select on public.tip_pledges
  for select to authenticated
  using (from_user_id = auth.uid() or to_user_id = auth.uid());
drop policy if exists tip_pledges_insert on public.tip_pledges;
create policy tip_pledges_insert on public.tip_pledges
  for insert to authenticated with check (from_user_id = auth.uid());

-- sponsors / local deals: public read of active rows; writes happen only in
-- the Supabase dashboard (no app-user write policy on purpose).
drop policy if exists sponsors_select_active on public.sponsors;
create policy sponsors_select_active on public.sponsors
  for select to anon, authenticated using (active);
drop policy if exists local_deals_select_active on public.local_deals;
create policy local_deals_select_active on public.local_deals
  for select to anon, authenticated using (active);

-- reports: reporter creates and can see their own; review in the dashboard.
drop policy if exists reports_insert on public.reports;
create policy reports_insert on public.reports
  for insert to authenticated with check (reporter_id = auth.uid());
drop policy if exists reports_select_own on public.reports;
create policy reports_select_own on public.reports
  for select to authenticated using (reporter_id = auth.uid());

-- blocks: fully private to the blocker.
drop policy if exists blocks_all_own on public.blocks;
create policy blocks_all_own on public.blocks
  for all to authenticated
  using (blocker_id = auth.uid()) with check (blocker_id = auth.uid());

-- ---------- realtime ----------
-- Live board, chat, and call requests. (RLS still applies to realtime.)
do $$
begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and tablename = 'statuses') then
    alter publication supabase_realtime add table public.statuses;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and tablename = 'messages') then
    alter publication supabase_realtime add table public.messages;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and tablename = 'call_requests') then
    alter publication supabase_realtime add table public.call_requests;
  end if;
end $$;

-- Note: expired statuses are hidden by policy/query, not deleted. To purge
-- old rows occasionally, run in the SQL editor:
--   delete from public.statuses where expires_at < now() - interval '7 days';
