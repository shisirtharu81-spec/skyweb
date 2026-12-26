-- VOLEXMC Supabase PostgreSQL Schema & Row Level Security (RLS) Migration
-- Run this script in your Supabase Dashboard -> SQL Editor.

create extension if not exists pgcrypto;

-- 1. User Profiles & Role Assignments
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text unique not null,
  display_name text not null default 'VOLEXMC Player',
  photo_url text not null default '',
  minecraft_username text,
  status text not null default 'Active' check (status in ('Active', 'Suspended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.user_roles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null default 'user' check (role in ('user', 'admin')),
  assigned_at timestamptz not null default now()
);

-- Security-definer helper for RLS admin checks (avoids recursive policy reads)
create or replace function public.is_admin(check_user_id uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.user_roles ur
    where ur.user_id = check_user_id
      and ur.role = 'admin'
  );
$$;

-- Automatically create profile + default 'user' role when someone signs up via Google or Email
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  default_name text;
  default_avatar text;
begin
  default_name := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'name'), ''),
    split_part(coalesce(new.email, 'player@volexmc.in'), '@', 1),
    'VOLEXMC Player'
  );
  default_avatar := coalesce(
    nullif(trim(new.raw_user_meta_data ->> 'avatar_url'), ''),
    nullif(trim(new.raw_user_meta_data ->> 'picture'), ''),
    ''
  );

  insert into public.profiles (id, email, display_name, photo_url)
  values (new.id, coalesce(new.email, new.id::text || '@no-email.local'), default_name, default_avatar)
  on conflict (id) do update
    set email = excluded.email,
        display_name = case
          when public.profiles.display_name = 'VOLEXMC Player' then excluded.display_name
          else public.profiles.display_name
        end,
        photo_url = case
          when public.profiles.photo_url = '' then excluded.photo_url
          else public.profiles.photo_url
        end,
        updated_at = now();

  insert into public.user_roles (user_id, role)
  values (new.id, 'user')
  on conflict (user_id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- 2. Store Catalog
create table if not exists public.categories (
  id text primary key,
  name text not null,
  slug text unique not null,
  icon text not null default 'star',
  sort_order integer not null default 1,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists public.products (
  id text primary key,
  name text not null,
  category_id text references public.categories (id) on delete set null,
  category_slug text not null,
  description text not null default '',
  perks jsonb not null default '[]'::jsonb,
  price_inr numeric(10, 2) not null check (price_inr >= 0),
  image_url text not null default '',
  accent_color text not null default '#8b5cf6',
  badge text not null default '',
  featured boolean not null default false,
  featured_order integer not null default 1,
  popular boolean not null default false,
  stock integer,
  active boolean not null default true,
  delivery_commands jsonb not null default '[]'::jsonb,
  compare_specs jsonb,
  tags jsonb,
  limited_offer_ends_at timestamptz,
  updated_at timestamptz not null default now()
);

-- 3. Orders, Items & Payments
create table if not exists public.orders (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete restrict,
  customer_email text,
  minecraft_username text not null,
  payment_method_id text not null,
  payment_method_name text not null,
  payment_proof_url text,
  transaction_ref text,
  coupon_code text,
  discount_inr numeric(10, 2) not null default 0,
  amount_inr numeric(10, 2) not null check (amount_inr >= 0),
  amount_npr numeric(10, 2),
  currency_displayed text not null default 'NPR',
  status text not null default 'AWAITING_VERIFICATION',
  delivery_status text,
  refund_status text not null default 'None',
  admin_notes text,
  rejection_reason text,
  commands jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id text not null references public.orders (id) on delete cascade,
  product_id text references public.products (id) on delete set null,
  product_name text not null,
  quantity integer not null check (quantity > 0),
  unit_price_inr numeric(10, 2) not null check (unit_price_inr >= 0),
  created_at timestamptz not null default now()
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  order_id text not null references public.orders (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete restrict,
  provider text not null,
  transaction_id text unique not null,
  amount_npr numeric(10, 2),
  amount_inr numeric(10, 2),
  status text not null default 'Pending',
  proof_url text,
  verified_by uuid references auth.users (id) on delete set null,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

-- 4. Minecraft Account Linking & Auth Codes
create table if not exists public.minecraft_accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  minecraft_uuid text unique,
  minecraft_username text unique not null,
  verified boolean not null default false,
  linked_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.auth_codes (
  code text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- 5. Support Tickets & Messages
create table if not exists public.support_tickets (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  minecraft_username text not null default '',
  subject text not null,
  category text not null default 'General',
  message text not null,
  status text not null default 'Open',
  admin_reply text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.support_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id text not null references public.support_tickets (id) on delete cascade,
  sender_id uuid not null references auth.users (id) on delete cascade,
  is_staff boolean not null default false,
  body text not null,
  created_at timestamptz not null default now()
);

-- 6. Refunds, Notifications, Wishlists, Coupons
create table if not exists public.refund_requests (
  id text primary key,
  order_id text not null references public.orders (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  minecraft_username text not null default '',
  amount_inr numeric(10, 2) not null default 0,
  reason text not null,
  status text not null default 'Requested',
  admin_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.notifications (
  id text primary key,
  user_id uuid references auth.users (id) on delete cascade,
  title text not null,
  message text not null,
  read boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.wishlists (
  user_id uuid not null references auth.users (id) on delete cascade,
  product_id text not null references public.products (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, product_id)
);

create table if not exists public.coupons (
  id text primary key,
  code text unique not null,
  discount_type text not null default 'percent',
  discount_value numeric(10, 2) not null check (discount_value >= 0),
  min_subtotal_inr numeric(10, 2) not null default 0,
  max_uses integer,
  uses_count integer not null default 0,
  active boolean not null default true,
  description text,
  expires_at timestamptz,
  updated_at timestamptz not null default now()
);

-- 7. Content, Telemetry & Audit Logs
create table if not exists public.announcements (
  id text primary key,
  title text not null,
  body text not null,
  tag text not null default 'News',
  pinned boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.server_events (
  id text primary key,
  title text not null,
  description text not null default '',
  starts_at timestamptz not null,
  ends_at timestamptz,
  reward_summary text,
  updated_at timestamptz not null default now()
);

create table if not exists public.server_statistics (
  id uuid primary key default gen_random_uuid(),
  server_key text not null default 'main',
  online_players integer not null default 0,
  max_players integer not null default 0,
  tps numeric(5, 2),
  recorded_at timestamptz not null default now()
);

create table if not exists public.plugin_data (
  id text primary key,
  order_id text references public.orders (id) on delete set null,
  minecraft_username text not null,
  command text not null,
  status text not null default 'Queued',
  attempts integer not null default 0,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.activity_logs (
  id text primary key,
  actor_id uuid references auth.users (id) on delete set null,
  actor_email text,
  action text not null,
  target_type text,
  target_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Enable Row Level Security (RLS) on every table
alter table public.profiles enable row level security;
alter table public.user_roles enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.payments enable row level security;
alter table public.minecraft_accounts enable row level security;
alter table public.auth_codes enable row level security;
alter table public.support_tickets enable row level security;
alter table public.support_messages enable row level security;
alter table public.refund_requests enable row level security;
alter table public.notifications enable row level security;
alter table public.wishlists enable row level security;
alter table public.coupons enable row level security;
alter table public.announcements enable row level security;
alter table public.server_events enable row level security;
alter table public.server_statistics enable row level security;
alter table public.plugin_data enable row level security;
alter table public.activity_logs enable row level security;

-- Profiles & Roles policies
create policy "Users can view own profile or admin" on public.profiles
  for select using (id = auth.uid() or public.is_admin());
create policy "Users can update own safe profile fields" on public.profiles
  for update using (id = auth.uid())
  with check (id = auth.uid() and status = (select p.status from public.profiles p where p.id = auth.uid()));
create policy "Admins can manage profiles" on public.profiles
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users can view own role or admin" on public.user_roles
  for select using (user_id = auth.uid() or public.is_admin());
create policy "Only admins can modify roles" on public.user_roles
  for all using (public.is_admin()) with check (public.is_admin());

-- Public store catalog read-only; admin write
create policy "Public read active categories" on public.categories
  for select using (active = true or public.is_admin());
create policy "Admins manage categories" on public.categories
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Public read active products" on public.products
  for select using (active = true or public.is_admin());
create policy "Admins manage products" on public.products
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Public read announcements" on public.announcements
  for select using (true);
create policy "Admins manage announcements" on public.announcements
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Public read server events" on public.server_events
  for select using (true);
create policy "Admins manage server events" on public.server_events
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Public read server stats" on public.server_statistics
  for select using (true);
create policy "Admins manage server stats" on public.server_statistics
  for all using (public.is_admin()) with check (public.is_admin());

-- Orders, Items & Payments (players read own; server/service_role or admin verifies)
create policy "Users view own orders or admin" on public.orders
  for select using (user_id = auth.uid() or public.is_admin());
create policy "Admins manage orders" on public.orders
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users view own order items or admin" on public.order_items
  for select using (
    exists (
      select 1 from public.orders o
      where o.id = order_id and (o.user_id = auth.uid() or public.is_admin())
    )
  );
create policy "Admins manage order items" on public.order_items
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users view own payments or admin" on public.payments
  for select using (user_id = auth.uid() or public.is_admin());
create policy "Admins manage payments" on public.payments
  for all using (public.is_admin()) with check (public.is_admin());

-- Minecraft linking
create policy "Users view own minecraft account or admin" on public.minecraft_accounts
  for select using (user_id = auth.uid() or public.is_admin());
create policy "Admins manage minecraft accounts" on public.minecraft_accounts
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users view own auth codes" on public.auth_codes
  for select using (user_id = auth.uid() or public.is_admin());

-- Support tickets & messages
create policy "Users view own tickets or admin" on public.support_tickets
  for select using (user_id = auth.uid() or public.is_admin());
create policy "Users create own tickets" on public.support_tickets
  for insert with check (user_id = auth.uid() and status = 'Open' and admin_reply is null);
create policy "Admins manage tickets" on public.support_tickets
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users view own ticket messages or admin" on public.support_messages
  for select using (
    exists (
      select 1 from public.support_tickets t
      where t.id = ticket_id and (t.user_id = auth.uid() or public.is_admin())
    )
  );
create policy "Users reply to own tickets" on public.support_messages
  for insert with check (
    sender_id = auth.uid() and is_staff = false and exists (
      select 1 from public.support_tickets t where t.id = ticket_id and t.user_id = auth.uid()
    )
  );
create policy "Admins manage support messages" on public.support_messages
  for all using (public.is_admin()) with check (public.is_admin());

-- Refunds, Notifications, Wishlists
create policy "Users view own refund requests or admin" on public.refund_requests
  for select using (user_id = auth.uid() or public.is_admin());
create policy "Users create own refund requests" on public.refund_requests
  for insert with check (user_id = auth.uid() and status = 'Requested');
create policy "Admins manage refunds" on public.refund_requests
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users view own or broadcast notifications" on public.notifications
  for select using (user_id = auth.uid() or user_id is null or public.is_admin());
create policy "Users mark own notifications read" on public.notifications
  for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "Admins manage notifications" on public.notifications
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Users manage own wishlist" on public.wishlists
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Admin-only tables (coupons, plugin queue, activity logs)
create policy "Admins manage coupons" on public.coupons
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Admins view plugin delivery queue" on public.plugin_data
  for all using (public.is_admin()) with check (public.is_admin());

create policy "Admins view activity logs" on public.activity_logs
  for all using (public.is_admin()) with check (public.is_admin());
