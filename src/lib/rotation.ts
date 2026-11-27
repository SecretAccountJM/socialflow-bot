import {
  ACCOUNT_LEVEL_SERVICES,
  PLATFORM_SERVICES,
  type Account,
  type PlannedTask,
  type Platform,
  type ServiceState,
  type ServiceType,
  type Video,
} from '../types.js';
import { isEligible } from './cooldown.js';

export interface RotationInput {
  accounts: Account[];
  videos: Video[];
  states: ServiceState[];
  now: Date;
  maxItemsPerRun: number;
  platformOrder?: Platform[];
}

function stateKey(accountId: string, videoId: string | null, serviceType: ServiceType): string {
  return `${accountId}::${videoId ?? 'ACCOUNT'}::${serviceType}`;
}

function compareLeastRecentlyChecked(a: Video, b: Video): number {
  const aTime = a.last_checked_at ? Date.parse(a.last_checked_at) : 0;
  const bTime = b.last_checked_at ? Date.parse(b.last_checked_at) : 0;
  if (aTime !== bTime) return aTime - bTime;
  const aCreated = a.created_at ? Date.parse(a.created_at) : 0;
  const bCreated = b.created_at ? Date.parse(b.created_at) : 0;
  return aCreated - bCreated;
}

/**
 * Plans the next batch of monitoring tasks with:
 * 1. Sequential same-platform account rotation (e.g. FB #1 first; once on cooldown/limit, rotates to FB #2).
 * 2. Independent per-service cooldown tracking (e.g. `followers` 24h cooldown does NOT block `views`/`reactions`/`shares`).
 * 3. Per-video round-robin rotation within each account (e.g. 5 TikTok videos rotate cleanly as each enters cooldown).
 */
export function planRotationTasks(input: RotationInput): PlannedTask[] {
  const {
    accounts,
    videos,
    states,
    now,
    maxItemsPerRun,
    platformOrder = ['youtube', 'facebook', 'tiktok', 'instagram'],
  } = input;

  if (maxItemsPerRun <= 0) return [];

  const stateMap = new Map<string, ServiceState>();
  for (const state of states) {
    stateMap.set(stateKey(state.account_id, state.video_id, state.service_type), state);
  }

  const enabledAccounts = accounts.filter((a) => a.enabled);
  const enabledVideosByAccount = new Map<string, Video[]>();
  for (const video of videos) {
    if (!video.enabled) continue;
    const list = enabledVideosByAccount.get(video.account_id) ?? [];
    list.push(video);
    enabledVideosByAccount.set(video.account_id, list);
  }
  for (const list of enabledVideosByAccount.values()) {
    list.sort(compareLeastRecentlyChecked);
  }

  const planned: PlannedTask[] = [];

  for (const platform of platformOrder) {
    const platformAccounts = enabledAccounts
      .filter((a) => a.platform === platform)
      .sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label));

    if (platformAccounts.length === 0) continue;

    const services = PLATFORM_SERVICES[platform];

    for (const serviceType of services) {
      if (planned.length >= maxItemsPerRun) return planned;

      const isAccountLevel = ACCOUNT_LEVEL_SERVICES.has(serviceType);

      // Same-platform sequential rotation:
      // Pick the first account (in sort_order) that still has an eligible target for this service.
      // If Account #1 is on cooldown/limit for this service, automatically rotate to Account #2.
      for (const account of platformAccounts) {
        if (isAccountLevel) {
          const state = stateMap.get(stateKey(account.id, null, serviceType));
          if (isEligible(state, now)) {
            planned.push({
              platform,
              serviceType,
              account,
              video: null,
              targetUrl: account.profile_url,
            });
            break; // One account per service per run so same-service limits are respected sequentially
          }
          continue;
        }

        // Video-level service: pick the least-recently-checked eligible video for this account
        const accountVideos = enabledVideosByAccount.get(account.id) ?? [];
        const eligibleVideo = accountVideos.find((video) => {
          const state = stateMap.get(stateKey(account.id, video.id, serviceType));
          return isEligible(state, now);
        });

        if (eligibleVideo) {
          planned.push({
            platform,
            serviceType,
            account,
            video: eligibleVideo,
            targetUrl: eligibleVideo.url,
          });
          break; // Finished picking the active account+video for this service; move to next service
        }
      }
    }
  }

  return planned;
}
