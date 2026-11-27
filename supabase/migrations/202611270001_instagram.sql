begin;
alter table public.accounts drop constraint if exists accounts_platform_check,
  add constraint accounts_platform_check check (platform in ('youtube', 'facebook', 'instagram', 'tiktok'));
alter table public.videos drop constraint if exists videos_platform_check,
  add constraint videos_platform_check check (platform in ('youtube', 'facebook', 'instagram', 'tiktok'));
alter table public.service_states drop constraint if exists service_states_platform_check,
  add constraint service_states_platform_check check (platform in ('youtube', 'facebook', 'instagram', 'tiktok'));
commit;
