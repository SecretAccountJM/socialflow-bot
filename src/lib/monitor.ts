import { chromium, type Browser } from 'playwright';
import {
  resolveServiceMonitorUrl,
  type CheckResult,
  type PlannedTask,
  type Platform,
  type ServiceType,
} from '../types.js';
import { attemptPage, logEvent, pageHttpIssue, safeText } from './diagnostics.js';
import { parseCooldownMinutes } from './cooldown.js';

const RESTRICTION_PATTERNS = [
  /verify you are human/i,
  /cf-turnstile/i,
  /access denied/i,
  /just a moment/i,
  /checking your browser/i,
  /solve the captcha/i,
];

// Match only real error/limit alerts — NOT static FAQ text like "without daily limit" or "within 24 hours"
const DAILY_LIMIT_PATTERNS = [
  /you have reached the daily limit/i,
  /daily limit reached/i,
  /come back tomorrow/i,
  /try again tomorrow/i,
];

// Match only real countdown/cooldown messages with an explicit time value (e.g. "Please wait 14m 30s")
const COOLDOWN_PATTERNS = [
  /please wait\s+\d+\s*(?:h|hr|hour|m|min|minute|s|sec|second)/i,
  /try again in\s+\d+\s*(?:h|hr|hour|m|min|minute|s|sec|second)/i,
  /cooldown.*?\d+\s*(?:h|hr|hour|m|min|minute|s|sec|second)/i,
];

/**
 * Classifies visible page text into a structured availability status.
 */
export function classifyPageText(
  bodyText: string,
  platform: Platform,
  serviceType: ServiceType
): CheckResult {
  if (RESTRICTION_PATTERNS.some((p) => p.test(bodyText))) {
    return {
      status: 'blocked_captcha',
      cooldownMinutes: 60,
      message: 'Stopped: CAPTCHA or access restriction detected on target page.',
    };
  }

  if (DAILY_LIMIT_PATTERNS.some((p) => p.test(bodyText))) {
    return {
      status: 'daily_limit',
      cooldownMinutes: 24 * 60,
      message: 'Daily limit detected; rotating to next account.',
    };
  }

  if (COOLDOWN_PATTERNS.some((p) => p.test(bodyText))) {
    const detectedMinutes = parseCooldownMinutes(bodyText);
    return {
      status: 'cooldown',
      cooldownMinutes: detectedMinutes,
      message: detectedMinutes
        ? `Cooldown active (~${detectedMinutes}m remaining).`
        : 'Cooldown active; rotating to next item.',
    };
  }

  return {
    status: 'ready',
    message: `Available for review (${platform} / ${serviceType}).`,
  };
}

/**
 * Inspects permitted availability status for a batch of planned tasks.
 * - Runs in safe DRY_RUN mode if `DRY_RUN=true` or `MONITOR_TARGET_URL` is not configured.
 * - Launches Headless Chromium only once for the batch and closes it cleanly.
 * - Strictly stops and flags `blocked_captcha` if any CAPTCHA, anti-bot gate, or access restriction is detected.
 */
export async function runMonitorBatch(
  tasks: PlannedTask[]
): Promise<Array<{ task: PlannedTask; result: CheckResult }>> {
  const targetUrl = process.env.MONITOR_TARGET_URL?.trim();
  const dryRun = process.env.DRY_RUN === 'true' || !targetUrl;

  if (dryRun) {
    return tasks.map((task) => ({
      task,
      result: {
        status: 'ready',
        message: `[DRY RUN] Ready for review: ${task.account.label} (${task.platform} / ${task.serviceType})`,
      },
    }));
  }

  const outcomes: Array<{ task: PlannedTask; result: CheckResult }> = [];
  let browser: Browser | null = null;

  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();

    for (const task of tasks) {
      const page = await context.newPage();
      const servicePageUrl =
        resolveServiceMonitorUrl(targetUrl, task.platform, task.serviceType) ?? targetUrl;
      try {
        const result = await attemptPage(page, async () => {
          const response = await page.goto(servicePageUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          const httpIssue = pageHttpIssue(response?.status() ?? 0, response?.headers()['retry-after']);
          if (httpIssue) return httpIssue;
          const bodyText = (await page.locator('body').innerText()).slice(0, 6000);
          return classifyPageText(bodyText, task.platform, task.serviceType);
        });
        outcomes.push({ task, result });
        if (result.status === 'blocked_captcha' || result.message.includes('HTTP 429')) break;
      } finally {
        await page.close().catch(error => logEvent('browser.cleanup_failed', { message: safeText(error) }));
      }
    }
  } finally {
    if (browser) {
      await browser.close().catch(error => logEvent('browser.cleanup_failed', { message: safeText(error) }));
    }
  }

  return outcomes;
}
