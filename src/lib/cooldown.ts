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
  const defaultMinutes = positiveMinutes(settings.default_cooldown_minutes, 60);
  const followerMinutes = positiveMinutes(settings.followers_cooldown_hours, 24) * 60;
  const accountDaily = serviceType === 'followers' || serviceType === 'subscribers';
  const providerMinutes = positiveMinutes(detectedMinutes, 0);
  let minimum: number;

  switch (status) {
    case 'ready':
      minimum = accountDaily ? followerMinutes : defaultMinutes;
      break;
    case 'daily_limit':
      minimum = Math.max(followerMinutes, 24 * 60);
      break;
    case 'blocked_captcha':
      minimum = accountDaily ? Math.max(followerMinutes, 60) : 60;
      break;
    case 'cooldown':
      minimum = accountDaily && !providerMinutes ? Math.max(defaultMinutes, followerMinutes) : defaultMinutes;
      break;
    default:
      minimum = accountDaily ? followerMinutes : 15;
  }

  const minutes = Math.ceil(Math.max(minimum, providerMinutes));
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

function positiveMinutes(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

const TIME_UNIT = 'hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s';
const DURATION_PART = new RegExp('([0-9]+)[ \t]*(' + TIME_UNIT + ')(?![a-z])', 'gi');
const COOLDOWN_NOTICE = new RegExp(
  '\\b(?:(?:please wait|try again in)[ \t]+|cooldown(?:[ \t]+(?:is|active|remaining)){0,2}(?:[ \t]*[:–-][ \t]*|[ \t]+))' +
    '((?:[0-9]+[ \t]*(?:' + TIME_UNIT + ')(?![a-z])[ \t]*)+)',
  'gi'
);

/** Parse compact and spaced durations, rounding any partial minute up. */
export function parseCooldownMinutes(text: string): number | undefined {
  let seconds = 0;
  for (const match of text.matchAll(DURATION_PART)) {
    const unit = match[2].toLowerCase()[0];
    const multiplier = unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
    seconds += Number(match[1]) * multiplier;
  }
  return Number.isSafeInteger(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : undefined;
}

/** Parse only durations attached to a retry notice, and honor the longest one. */
export function findCooldownNotice(text: string): { minutes?: number } | undefined {
  let notice: { minutes?: number } | undefined;
  for (const match of text.matchAll(COOLDOWN_NOTICE)) {
    const minutes = parseCooldownMinutes(match[1]);
    notice = { minutes: Math.max(notice?.minutes ?? 0, minutes ?? 0) || undefined };
  }
  return notice;
}
