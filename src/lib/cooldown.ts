import type { BotSettings, CheckStatus, ServiceState, ServiceType } from '../types.js';

/**
 * Returns true if the given service state is eligible to be checked right now.
 */
export function isEligible(state: ServiceState | undefined, now: Date): boolean {
  if (!state) return true;
  if (!state.cooldown_until) return true;
  const cooldownTime = Date.parse(state.cooldown_until);
  if (Number.isNaN(cooldownTime)) return true;
  return cooldownTime <= now.getTime();
}

/**
 * Computes the next cooldown timestamp based on service type, status, and optional detected minutes.
 * - `followers` defaults to 24 hours (configurable via `settings.followers_cooldown_hours`).
 * - `daily_limit` defaults to 24 hours.
 * - `blocked_captcha` pauses for at least 60 minutes so we strictly respect service restrictions.
 */
export function computeCooldownUntil(
  serviceType: ServiceType,
  status: CheckStatus,
  now: Date,
  settings: Pick<BotSettings, 'default_cooldown_minutes' | 'followers_cooldown_hours'>,
  detectedMinutes?: number
): string | null {
  if (status === 'ready') {
    // Still apply a short default cooldown after notifying so the same item rotates to the next account/video
    const isAccountDaily = serviceType === 'followers' || serviceType === 'subscribers';
    const mins =
      detectedMinutes && detectedMinutes > 0
        ? detectedMinutes
        : isAccountDaily
          ? settings.followers_cooldown_hours * 60
          : settings.default_cooldown_minutes;
    return new Date(now.getTime() + mins * 60_000).toISOString();
  }

  if (status === 'daily_limit' || serviceType === 'followers' || serviceType === 'subscribers') {
    const hours = settings.followers_cooldown_hours || 24;
    const mins = detectedMinutes && detectedMinutes > 0 ? detectedMinutes : hours * 60;
    return new Date(now.getTime() + mins * 60_000).toISOString();
  }

  if (status === 'blocked_captcha') {
    const mins = Math.max(detectedMinutes ?? 60, 60);
    return new Date(now.getTime() + mins * 60_000).toISOString();
  }

  if (status === 'cooldown') {
    const mins =
      detectedMinutes && detectedMinutes > 0 ? detectedMinutes : settings.default_cooldown_minutes;
    return new Date(now.getTime() + mins * 60_000).toISOString();
  }

  // On transient error, retry after 15 minutes
  return new Date(now.getTime() + 15 * 60_000).toISOString();
}

/**
 * Parses common cooldown text like "wait 12 minutes", "1 hour 30 minutes", "45m", "24h" into minutes.
 */
export function parseCooldownMinutes(text: string): number | undefined {
  const lower = text.toLowerCase();
  let totalMinutes = 0;

  const hoursMatch = lower.match(/(\d+)\s*(?:hours?|hrs?|h)\b/);
  if (hoursMatch) {
    totalMinutes += Number.parseInt(hoursMatch[1], 10) * 60;
  }

  const minsMatch = lower.match(/(\d+)\s*(?:minutes?|mins?|m)\b/);
  if (minsMatch) {
    totalMinutes += Number.parseInt(minsMatch[1], 10);
  }

  if (totalMinutes > 0) return totalMinutes;

  const secsMatch = lower.match(/(\d+)\s*(?:seconds?|secs?|s)\b/);
  if (secsMatch) {
    return Math.max(1, Math.ceil(Number.parseInt(secsMatch[1], 10) / 60));
  }

  return undefined;
}
