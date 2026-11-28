import { expect, it } from 'vitest';
import { accepted, likesService, nextFreeTask, nextLikesVideo, pendingNotified, manuallyConfirmed, pendingAlertClaimed } from '../src/lib/zefame.js';
import type { Account, Video, ServiceState } from '../src/types.js';

it('alternates accounts and advances each video queue only after acceptance', () => {
  const accounts: Account[] = ['A', 'B', 'C', 'D'].map((id, sort_order) => ({
    id, label: id, platform: (['facebook', 'instagram', 'tiktok', 'youtube'] as const)[sort_order], profile_url: id, sort_order, enabled: true, auto_discover: false,
  }));
  const videos: Video[] = accounts.flatMap(a => [1, 2].map(n => ({
    id: a.id + n, account_id: a.id, platform: a.platform, url: a.id + n,
    enabled: true, title: null, last_checked_at: null, source: 'manual' as const,
  })));
  const states: ServiceState[] = [];
  for (const id of ['A1', 'B1', 'C1', 'D1', 'A2', 'B2', 'C2', 'D2', 'A1']) {
    const now = new Date(1000 * states.length);
    const target = nextLikesVideo(accounts, videos, states, now)!;
    expect(target.video.id).toBe(id);
    states.push({ account_id: target.account.id, video_id: id, platform: target.account.platform, service_type: likesService(target.account.platform),
      status: 'ready', last_checked_at: now.toISOString(), last_message: accepted, cooldown_until: null });
  }
  states[0].cooldown_until = new Date(60_000).toISOString();
  expect(nextLikesVideo(accounts, videos, states, new Date(5000))).toBeUndefined();
});



it('visits all 15 free services and uses the appropriate target for each', () => {
  const platforms = ['facebook','instagram','tiktok','youtube'] as const;
  const accounts: Account[] = platforms.map((platform, sort_order) => ({
    platform, sort_order, id: platform, label: platform, profile_url: 'profile',
    enabled: true, auto_discover: false,
  }));
  const videos: Video[] = accounts.map(a => ({
    id: a.id, platform: a.platform, account_id: a.id, url: 'https://example.com/reel/1',
    title: null, source: 'manual', enabled: true, last_checked_at: null,
  }));
  const states: ServiceState[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < 60 && seen.size < 15; i++) {
    const now = new Date(i * 1000);
    const task = nextFreeTask(accounts, videos, states, now)!;
    seen.add(task.platform + '/' + task.serviceType);
    const profile = ['followers','subscribers','story_views'].includes(task.serviceType);
    expect(task.targetUrl).toBe(profile ? 'profile' : videos[0].url);
    states.push({ account_id: task.account.id, platform: task.platform, video_id: task.video?.id ?? null,
      service_type: task.serviceType, status: 'ready', cooldown_until: null,
      last_checked_at: now.toISOString(), last_message: 'Zefame accepted the request.' });
  }
  expect(seen.size).toBe(15);
});

it('leaves unconfirmed TikTok likes on hold and selects shares without retrying likes', () => {
  const account: Account = {
    platform: 'tiktok', sort_order: 1, id: 'tt1', label: 'TT1',
    profile_url: 'profile', enabled: true, auto_discover: false,
  };
  const video: Video = {
    id: 'v1', platform: 'tiktok', account_id: account.id, url: 'video',
    title: null, source: 'manual', enabled: true, last_checked_at: null,
  };
  const now = new Date(0);
  const heldStates: Pick<ServiceState, 'service_type' | 'status' | 'cooldown_until' | 'last_message'>[] = [
    { service_type: 'views', status: 'error', cooldown_until: new Date(60_000).toISOString(),
      last_message: 'Unconfirmed TikTok views request deferred for review.' },
    { service_type: 'likes', status: 'error', cooldown_until: null, last_message: pendingNotified },
  ];
  const states = heldStates.map(state => ({ ...state, platform: account.platform, account_id: account.id, video_id: video.id,
    last_checked_at: now.toISOString() }));

  expect(nextFreeTask([account], [video], states, now)?.serviceType).toBe('shares');

  states[1].last_message = pendingAlertClaimed;
  expect(nextFreeTask([account], [video], states, now)?.serviceType).toBe('shares');
  states[1].last_message = manuallyConfirmed;
  states[1].status = 'ready';
  expect(nextFreeTask([account], [video], states, now)?.serviceType).toBe('shares');
  expect(nextLikesVideo([account], [video], states, now)).toBeUndefined();

  // An explicit provider cooldown continues to block live submissions.
  states[0].status = 'cooldown';
  expect(nextFreeTask([account], [video], states, now)).toBeUndefined();
});
