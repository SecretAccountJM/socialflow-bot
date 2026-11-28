export type Platform = 'youtube' | 'facebook' | 'instagram' | 'tiktok';

export type ServiceType =
  | 'views'
  | 'reactions'
  | 'shares'
  | 'likes'
  | 'story_views'
  | 'saves'
  | 'followers'
  | 'subscribers';

export type CheckStatus = 'ready' | 'cooldown' | 'daily_limit' | 'blocked_captcha' | 'error';

export interface BotSettings {
  id: number;
  auto_check_enabled: boolean;
  max_items_per_run: number;
  default_cooldown_minutes: number;
  followers_cooldown_hours: number;
}

export interface Account {
  id: string;
  platform: Platform;
  label: string;
  profile_url: string;
  sort_order: number;
  auto_discover: boolean;
  enabled: boolean;
  created_at?: string;
}

export interface Video {
  id: string;
  account_id: string;
  platform: Platform;
  url: string;
  title: string | null;
  source: 'manual' | 'auto_discovered';
  enabled: boolean;
  last_checked_at: string | null;
  created_at?: string;
}

export interface ServiceState {
  id?: string;
  account_id: string;
  video_id: string | null;
  platform: Platform;
  service_type: ServiceType;
  status: CheckStatus;
  last_checked_at: string | null;
  cooldown_until: string | null;
  last_message: string | null;
}

export interface PlannedTask {
  platform: Platform;
  serviceType: ServiceType;
  account: Account;
  video: Video | null;
  targetUrl: string;
}

export type FailureKind = 'timeout' | 'network' | 'unexpected';

export interface CheckResult {
  confirmed?: boolean;
  failureKind?: FailureKind;
  turnstileCode?: string;
  screenshot?: string;
  status: CheckStatus;
  cooldownMinutes?: number;
  message: string;
}

export interface DiscoveredVideo {
  url: string;
  title: string | null;
}

export const ACCOUNT_LEVEL_SERVICES: ReadonlySet<ServiceType> = new Set([
  'followers',
  'subscribers',
  'story_views',
]);

export const PLATFORM_SERVICES: Record<Platform, ServiceType[]> = {
  instagram: ['likes', 'views', 'followers', 'story_views'],
  youtube: ['views', 'likes', 'subscribers'],
  facebook: ['views', 'reactions', 'followers'],
  tiktok: ['views', 'likes', 'shares', 'saves', 'followers'],
};

export const SERVICE_PAGE_PATHS: Partial<Record<`${Platform}:${ServiceType}`, string>> = {
  'instagram:views': '/en/free-instagram-views',
  'instagram:followers': '/en/free-instagram-followers',
  'instagram:story_views': '/en/free-instagram-story-views',
  'instagram:likes': '/en/free-instagram-likes',
  'youtube:views': '/en/free-youtube-views',
  'youtube:likes': '/en/free-youtube-likes',
  'youtube:subscribers': '/en/free-youtube-subscribers',
  'facebook:views': '/en/free-facebook-views',
  'facebook:reactions': '/en/free-facebook-post-likes',
  'facebook:followers': '/en/free-facebook-followers',
  'tiktok:views': '/en/free-tiktok-views',
  'tiktok:likes': '/en/free-tiktok-likes',
  'tiktok:shares': '/en/free-tiktok-shares',
  'tiktok:saves': '/en/free-tiktok-saves',
  'tiktok:followers': '/en/free-tiktok-followers',
};

export function resolveServiceMonitorUrl(
  baseUrl: string | undefined,
  platform: Platform,
  serviceType: ServiceType
): string | null {
  if (!baseUrl) return null;
  try {
    const parsed = new URL(baseUrl);
    const servicePath = SERVICE_PAGE_PATHS[`${platform}:${serviceType}`];
    return servicePath ? `${parsed.origin}${servicePath}` : baseUrl;
  } catch {
    return baseUrl;
  }
}
