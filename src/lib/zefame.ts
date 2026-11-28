import { chromium, type Browser, type Page } from 'playwright';
import type { Account, CheckResult, ServiceState, Video } from '../types.js';
import { resolveServiceMonitorUrl, type Platform, type PlannedTask, ACCOUNT_LEVEL_SERVICES, PLATFORM_SERVICES } from '../types.js';
import { attemptPage, classifyFailure, logEvent, pageHttpIssue, safeText, type BrowserEvidence } from './diagnostics.js';
import { isEligible } from './cooldown.js';
import { classifyPageText } from './monitor.js';

export const manuallyConfirmed = 'Zefame accepted the request (manually verified).';
const previousAcceptance = 'Zefame accepted the free TikTok likes request.';
export const accepted = 'Zefame accepted the free likes request.';
export function likesService(platform: Platform): 'reactions' | 'likes' {
  return platform === 'facebook' ? 'reactions' : 'likes';
}
export const pending = 'Submission outcome unknown. Check the request before resuming.';
export const pendingNotified = pending + ' Telegram notified.';
export const pendingAlertClaimed = pending + ' Alert recorded.';

export function isUnconfirmed(state: ServiceState): boolean {
  return [pending, pendingNotified, pendingAlertClaimed].includes(state.last_message ?? '');
}

function hasActiveProviderRestriction(states: ServiceState[], now: Date): boolean {
  return states.some(state =>
    ['cooldown', 'daily_limit', 'blocked_captcha'].includes(state.status) && !isEligible(state, now)
  );
}

export function nextLikesVideo(accounts: Account[], videos: Video[], states: ServiceState[], now: Date) {
  if (hasActiveProviderRestriction(states, now)) return;
  const likes = states.filter(s => s.service_type === likesService(s.platform));
  if (likes.some(s => isUnconfirmed(s) ||
    (s.cooldown_until && Date.parse(s.cooldown_until) > now.getTime()))) return;
  const history = likes.filter(s => [accepted, previousAcceptance, manuallyConfirmed].includes(s.last_message ?? ''))
    .sort((a, b) => (b.last_checked_at ?? '').localeCompare(a.last_checked_at ?? ''));
  const queue = accounts.filter(a => a.enabled)
    .sort((a, b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  const last = queue.findIndex(a => a.id === history[0]?.account_id);
  for (const account of [...queue.slice(last + 1), ...queue.slice(0, last + 1)]) {
    const rank = (v: Video) => history.find(s => s.video_id === v.id)?.last_checked_at ?? '';
    const video = videos.filter(v => v.enabled && v.account_id === account.id && v.platform === account.platform &&
      !likes.some(state => state.video_id === v.id && state.last_message === manuallyConfirmed))
      .sort((a, b) => rank(a).localeCompare(rank(b)) || (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id))[0];
    if (video) return { account, video };
  }
}

export function nextFreeTask(accounts: Account[], videos: Video[], states: ServiceState[], now: Date): PlannedTask | undefined {
  const active = (s: ServiceState) => Date.parse(s.cooldown_until ?? '') > now.getTime();
  if (hasActiveProviderRestriction(states, now)) return;
  const confirmed = states.filter(s => [accepted, previousAcceptance, manuallyConfirmed, 'Zefame accepted the request.'].includes(s.last_message ?? ''))
    .sort((a, b) => (b.last_checked_at ?? '').localeCompare(a.last_checked_at ?? ''));
  const queue = accounts.filter(a => a.enabled).sort((a,b) => a.sort_order - b.sort_order || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  const start = queue.findIndex(a => a.id === confirmed[0]?.account_id) + 1;
  for (const account of [...queue.slice(start), ...queue.slice(0,start)]) {
    const lastUsed = (service: string) => confirmed.find(s => s.platform === account.platform && s.service_type === service)?.last_checked_at ?? '';
    const services = [...PLATFORM_SERVICES[account.platform]].sort((a,b) => lastUsed(a).localeCompare(lastUsed(b)));
    for (const serviceType of services) {
      const matches = (s: ServiceState) => s.platform === account.platform && s.service_type === serviceType;
      if (states.some(s => matches(s) && (active(s) || isUnconfirmed(s)))) continue;
      const base = { account, platform: account.platform, serviceType };
      const manuallyCompleted = (videoId: string | null) => states.some(state =>
        matches(state) && state.account_id === account.id && state.video_id === videoId &&
        state.last_message === manuallyConfirmed
      );
      if (ACCOUNT_LEVEL_SERVICES.has(serviceType)) {
        if (manuallyCompleted(null)) continue;
        return { ...base, video: null, targetUrl: account.profile_url };
      }
      const rank = (v: Video) => confirmed.find(s => matches(s) && s.video_id === v.id)?.last_checked_at ?? '';
      const video = videos.filter(v => v.enabled && v.account_id === account.id && v.platform === account.platform && !manuallyCompleted(v.id) &&
        (account.platform !== 'instagram' || serviceType !== 'views' || /\/reels?\//i.test(v.url)))
        .sort((a,b) => rank(a).localeCompare(rank(b)) || (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id))[0];
      if (video) return { ...base, video, targetUrl: video.url };
    }
  }
}

export async function submitService(page: Page, task: PlannedTask, beforeClick: () => Promise<void>, evidence?: BrowserEvidence, attemptId?: string): Promise<CheckResult> {
  const { serviceType: service, platform } = task;
  const url = resolveServiceMonitorUrl('https://zefame.com', platform, service);
  if (!url) throw new Error('Missing service page');
  let turnstileFailed = false;
  page.on('console', message => {
    if (/Turnstile verification failed/i.test(message.text())) turnstileFailed = true;
  });
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
  const httpIssue = pageHttpIssue(response?.status() ?? 0, response?.headers()['retry-after']);
  if (httpIssue) return httpIssue;
  const body = page.locator('body');
  const verificationFrame = page.locator('iframe[src*="challenges.cloudflare.com"]:visible').first();
  const classify = async (): Promise<CheckResult> => {
    if (turnstileFailed || evidence?.verificationFailed || await verificationFrame.isVisible()) {
      return {
        status: 'blocked_captcha',
        message: turnstileFailed || evidence?.verificationFailed
          ? 'Zefame Turnstile verification failed. Manual verification is required.'
          : 'Zefame requires manual browser verification.',
      };
    }
    return classifyPageText(await body.innerText(), platform, service);
  };
  const initial = await classify();
  if (initial.status !== 'ready') return initial;
  if (await page.getByText(/maintenance: service temporarily unavailable/i).first().isVisible()) {
    return { status: 'error', message: 'Service temporarily unavailable.' };
  }
  const input = page.getByPlaceholder(/paste your/i);
  const button = page.getByRole('button', { name: /^get now/i });
  await input.fill(task.targetUrl);
  await button.click({ trial: true });
  if (new URL(page.url()).origin !== 'https://zefame.com') throw new Error('Unexpected service origin');
  const success = page.getByRole('heading', { name: /^success$/i });
  if (await success.isVisible()) throw new Error('Confirmation already visible before submission');
  const finalCheck = await classify();
  if (finalCheck.status !== 'ready') return finalCheck;
  await beforeClick();
  await button.click();
  const errorHeading = page.getByRole('heading', { name: /^(?:order error|an error occurred\. please try again\.?)$/i });
  const countdown = page.getByText(/please wait for the countdown to finish/i).first();
  const timer = page.locator('#timeTimer');
  let stage: 'submitted' | 'countdown' | 'processing' = 'submitted';
  // Leave time for Zefame to process the order after its 60-second countdown.
  const deadline = performance.now() + 150_000;
  while (performance.now() < deadline) {
    const result = await classify();
    if (result.status !== 'ready') return result;
    if (await success.isVisible()) return { status: 'ready', confirmed: true, message: service === likesService(platform) ? accepted : 'Zefame accepted the request.' };
    if (await errorHeading.first().isVisible()) {
      throw new Error('Zefame displayed an error without confirming the request.');
    }
    if (stage !== 'processing' && await countdown.isVisible()) {
      if (await timer.isVisible() && /^loading/i.test((await timer.innerText()).trim())) {
        stage = 'processing';
        logEvent('browser.countdown_finished', { attemptId, platform, service });
      } else if (stage === 'submitted') {
        stage = 'countdown';
        logEvent('browser.countdown_started', { attemptId, platform, service });
      }
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const timeout = {
    submitted: 'Zefame showed neither a countdown nor a confirmation.',
    countdown: 'Zefame did not advance from the verification countdown to order processing.',
    processing: 'Zefame finished the countdown but did not confirm the order.',
  };
  return { status: 'error', failureKind: 'timeout', message: timeout[stage] };
}

export async function runService(task: PlannedTask, beforeClick: () => Promise<void>, attemptId?: string): Promise<CheckResult> {
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    return await attemptPage(page, evidence => submitService(page, task, beforeClick, evidence, attemptId), attemptId);
  } catch (error) {
    const failure = classifyFailure(error);
    logEvent('browser.start_failed', { attemptId, failureKind: failure.kind, message: failure.message });
    return { status: 'error', failureKind: failure.kind, message: failure.message };
  } finally {
    await browser?.close().catch(error => logEvent('browser.cleanup_failed', { attemptId, message: safeText(error) }));
  }
}
