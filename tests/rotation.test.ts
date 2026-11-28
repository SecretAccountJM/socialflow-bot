import { describe, expect, it } from 'vitest';
import { computeCooldownUntil, parseCooldownMinutes } from '../src/lib/cooldown.js';
import { planRotationTasks } from '../src/lib/rotation.js';
import type { Account, ServiceState, Video } from '../src/types.js';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const ONE_HOUR_LATER = new Date(NOW.getTime() + 60 * 60_000).toISOString();
const ONE_DAY_LATER = new Date(NOW.getTime() + 24 * 60 * 60_000).toISOString();

const accounts: Account[] = [
  {
    id: 'acc-yt-1',
    platform: 'youtube',
    label: 'YT1',
    profile_url: 'https://youtube.com/@yt1',
    sort_order: 1,
    auto_discover: true,
    enabled: true,
  },
  {
    id: 'acc-fb-1',
    platform: 'facebook',
    label: 'FB1',
    profile_url: 'https://facebook.com/fb1',
    sort_order: 1,
    auto_discover: true,
    enabled: true,
  },
  {
    id: 'acc-fb-2',
    platform: 'facebook',
    label: 'FB2',
    profile_url: 'https://facebook.com/fb2',
    sort_order: 2,
    auto_discover: true,
    enabled: true,
  },
  {
    id: 'acc-tt-1',
    platform: 'tiktok',
    label: 'TT1',
    profile_url: 'https://tiktok.com/@tt1',
    sort_order: 1,
    auto_discover: true,
    enabled: true,
  },
];

describe('planRotationTasks', () => {
  it('prioritizes FB1 first, then rotates to FB2 when FB1 hits cooldown/daily limit', () => {
    const videos: Video[] = [
      {
        id: 'vid-fb1-1',
        account_id: 'acc-fb-1',
        platform: 'facebook',
        url: 'https://facebook.com/fb1/videos/1',
        title: 'FB1 Video',
        source: 'manual',
        enabled: true,
        last_checked_at: null,
      },
      {
        id: 'vid-fb2-1',
        account_id: 'acc-fb-2',
        platform: 'facebook',
        url: 'https://facebook.com/fb2/videos/1',
        title: 'FB2 Video',
        source: 'manual',
        enabled: true,
        last_checked_at: null,
      },
    ];

    // FB1 followers is on 24h daily limit, FB1 views is on cooldown,
    // while FB1 reactions & shares are STILL ready!
    const states: ServiceState[] = [
      {
        account_id: 'acc-fb-1',
        video_id: null,
        platform: 'facebook',
        service_type: 'followers',
        status: 'daily_limit',
        last_checked_at: NOW.toISOString(),
        cooldown_until: ONE_DAY_LATER,
        last_message: '24h limit',
      },
      {
        account_id: 'acc-fb-1',
        video_id: 'vid-fb1-1',
        platform: 'facebook',
        service_type: 'views',
        status: 'cooldown',
        last_checked_at: NOW.toISOString(),
        cooldown_until: ONE_HOUR_LATER,
        last_message: 'cooldown',
      },
    ];

    const tasks = planRotationTasks({
      accounts,
      videos,
      states,
      now: NOW,
      maxItemsPerRun: 10,
      platformOrder: ['facebook'],
    });

    const byService = Object.fromEntries(tasks.map((t) => [t.serviceType, t.account.label]));
    expect(byService.views).toBe('FB2'); // rotated to FB2 because FB1 views is on cooldown
    expect(byService.followers).toBe('FB2'); // rotated to FB2 because FB1 followers is on 24h limit
    expect(byService.reactions).toBe('FB1'); // FB1 reactions still runs independently!
  });

  it('rotates through 5 TikTok videos cleanly as each enters cooldown', () => {
    const videos: Video[] = [1, 2, 3, 4, 5].map((n) => ({
      id: `vid-tt-${n}`,
      account_id: 'acc-tt-1',
      platform: 'tiktok',
      url: `https://www.tiktok.com/@tt1/video/${n}`,
      title: `TikTok ${n}`,
      source: 'manual',
      enabled: true,
      last_checked_at: n === 1 ? '2026-11-27T11:55:00.000Z' : null,
    }));

    const states: ServiceState[] = [
      {
        account_id: 'acc-tt-1',
        video_id: 'vid-tt-1',
        platform: 'tiktok',
        service_type: 'views',
        status: 'cooldown',
        last_checked_at: '2026-11-27T11:55:00.000Z',
        cooldown_until: ONE_HOUR_LATER,
        last_message: 'cooldown',
      },
    ];

    const tasks = planRotationTasks({
      accounts,
      videos,
      states,
      now: NOW,
      maxItemsPerRun: 10,
      platformOrder: ['tiktok'],
    });

    const viewsTask = tasks.find((t) => t.serviceType === 'views');
    expect(viewsTask?.video?.id).toBe('vid-tt-2');
  });

  it('returns empty list when all accounts/videos are on cooldown (skips browser launch)', () => {
    const videos: Video[] = [
      {
        id: 'vid-yt-1',
        account_id: 'acc-yt-1',
        platform: 'youtube',
        url: 'https://youtube.com/watch?v=abcdefghijk',
        title: 'YT 1',
        source: 'manual',
        enabled: true,
        last_checked_at: NOW.toISOString(),
      },
    ];

    const states: ServiceState[] = [
      {
        account_id: 'acc-yt-1',
        video_id: 'vid-yt-1',
        platform: 'youtube',
        service_type: 'views',
        status: 'cooldown',
        last_checked_at: NOW.toISOString(),
        cooldown_until: ONE_HOUR_LATER,
        last_message: null,
      },
      {
        account_id: 'acc-yt-1',
        video_id: 'vid-yt-1',
        platform: 'youtube',
        service_type: 'likes',
        status: 'cooldown',
        last_checked_at: NOW.toISOString(),
        cooldown_until: ONE_HOUR_LATER,
        last_message: null,
      },
      {
        account_id: 'acc-yt-1',
        video_id: null,
        platform: 'youtube',
        service_type: 'subscribers',
        status: 'daily_limit',
        last_checked_at: NOW.toISOString(),
        cooldown_until: ONE_DAY_LATER,
        last_message: null,
      },
    ];

    const tasks = planRotationTasks({
      accounts: [accounts[0]],
      videos,
      states,
      now: NOW,
      maxItemsPerRun: 6,
      platformOrder: ['youtube'],
    });

    expect(tasks).toHaveLength(0);
  });
});

describe('cooldown helpers', () => {
  it('uses 24h cooldown for followers and default cooldown for views', () => {
    const settings = { default_cooldown_minutes: 60, followers_cooldown_hours: 24 };
    const followersUntil = computeCooldownUntil('followers', 'ready', NOW, settings);
    const viewsUntil = computeCooldownUntil('views', 'ready', NOW, settings);

    expect(Date.parse(followersUntil!) - NOW.getTime()).toBe(24 * 60 * 60_000);
    expect(Date.parse(viewsUntil!) - NOW.getTime()).toBe(60 * 60_000);
  });

  it('uses the longer of the provider and local cooldowns', () => {
    const settings = { default_cooldown_minutes: 60, followers_cooldown_hours: 24 };
    expect(computeCooldownUntil('likes', 'cooldown', NOW, settings, 15)).toBe(ONE_HOUR_LATER);
    expect(computeCooldownUntil('likes', 'cooldown', NOW, settings, 120)).toBe(new Date(NOW.getTime() + 120 * 60_000).toISOString());
    expect(computeCooldownUntil('likes', 'daily_limit', NOW, settings, 15)).toBe(ONE_DAY_LATER);
  });

  it('parses human cooldown text into minutes', () => {
    expect(parseCooldownMinutes('Please wait 1 hour 30 minutes')).toBe(90);
    expect(parseCooldownMinutes('Try again in 15 mins')).toBe(15);
    expect(parseCooldownMinutes('Wait 45 seconds')).toBe(1);
    expect(parseCooldownMinutes('Please wait 14m30s')).toBe(15);
  });
});
