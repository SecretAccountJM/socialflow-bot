-- SocialFlow Option B: Telegram Bot + Supabase + GitHub Actions
-- Run this SQL once in your Supabase SQL Editor.

create extension if not exists pgcrypto;

-- 1. Global bot settings (single row id = 1)
create table if not exists public.bot_settings (
  id integer primary key check (id = 1),
  auto_check_enabled boolean not null default true,
  max_items_per_run integer not null default 30,
  default_cooldown_minutes integer not null default 60,
  followers_cooldown_hours integer not null default 24,
  updated_at timestamptz not null default now()
);

insert into public.bot_settings (id)
values (1)
on conflict (id) do nothing;

-- 2. Tracked social media accounts (e.g. 1 YT, 2 FB, 1 TikTok)
create table if not exists public.accounts (
  id uuid primary key default gen_random_uuid(),
  platform text not null check (platform in ('youtube', 'facebook', 'instagram', 'tiktok')),
  label text not null,
  profile_url text not null,
  sort_order integer not null default 1,
  auto_discover boolean not null default true,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  unique (platform, profile_url)
);

-- 3. Tracked videos per account (manual or auto-discovered)
create table if not exists public.videos (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'facebook', 'instagram', 'tiktok')),
  url text not null unique,
  title text,
  source text not null default 'manual' check (source in ('manual', 'auto_discovered')),
  enabled boolean not null default true,
  last_checked_at timestamptz,
  created_at timestamptz not null default now()
);

-- 4. Per-service cooldown & status tracking
--    video_id IS NULL  -> account-level service (e.g. followers, 24h cooldown)
--    video_id NOT NULL -> video-level service (e.g. views, reactions, shares, likes)
create table if not exists public.service_states (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts(id) on delete cascade,
  video_id uuid references public.videos(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'facebook', 'instagram', 'tiktok')),
  service_type text not null check (service_type in ('views', 'reactions', 'shares', 'likes', 'story_views', 'saves', 'followers', 'subscribers')),
  status text not null default 'ready' check (status in ('ready', 'cooldown', 'daily_limit', 'blocked_captcha', 'error')),
  last_checked_at timestamptz,
  cooldown_until timestamptz,
  last_message text,
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_service_states_account_level
  on public.service_states (account_id, service_type)
  where video_id is null;

create unique index if not exists idx_service_states_video_level
  on public.service_states (account_id, video_id, service_type)
  where video_id is not null;

-- 5. Audit log of checks
create table if not exists public.check_logs (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references public.accounts(id) on delete set null,
  video_id uuid references public.videos(id) on delete set null,
  platform text not null,
  service_type text not null,
  status text not null,
  details text,
  checked_at timestamptz not null default now()
);

create index if not exists idx_videos_account_checked
  on public.videos (account_id, last_checked_at nulls first);

create index if not exists idx_service_states_cooldown
  on public.service_states (platform, service_type, cooldown_until);

create index if not exists idx_check_logs_recent
  on public.check_logs (checked_at desc);
