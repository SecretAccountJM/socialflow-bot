import { chromium, type Browser } from 'playwright';
import { resolveServiceMonitorUrl, type CheckResult, type PlannedTask } from '../types.js';
import { parseCooldownMinutes } from './cooldown.js';

const RESTRICTION_PATTERNS = [
  /captcha/i,
  /verify you are human/i,
  /cf-turnstile/i,
  /access denied/i,
  /just a moment/i,
  /cloudflare/i,
];

const DAILY_LIMIT_PATTERNS = [/daily limit/i, /limit reached/i, /try again tomorrow/i, /24\s*hours?/i];
const COOLDOWN_PATTERNS = [/cooldown/i, /please wait/i, /try again in/i, /wait\s+\d+/i];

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
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });

    for (const task of tasks) {
      const page = await context.newPage();
      const servicePageUrl =
        resolveServiceMonitorUrl(targetUrl, task.platform, task.serviceType) ?? targetUrl;
      try {
        await page.goto(servicePageUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        const bodyText = (await page.locator('body').innerText()).slice(0, 6000);

        if (RESTRICTION_PATTERNS.some((p) => p.test(bodyText))) {
          outcomes.push({
            task,
            result: {
              status: 'blocked_captcha',
              cooldownMinutes: 60,
              message: 'Stopped: CAPTCHA or access restriction detected on target page.',
            },
          });
          // Stop the rest of the batch immediately to respect site restrictions
          break;
        }

        if (DAILY_LIMIT_PATTERNS.some((p) => p.test(bodyText))) {
          outcomes.push({
            task,
            result: {
              status: 'daily_limit',
              cooldownMinutes: 24 * 60,
              message: 'Daily limit detected; rotating to next account.',
            },
          });
          continue;
        }

        if (COOLDOWN_PATTERNS.some((p) => p.test(bodyText))) {
          const detectedMinutes = parseCooldownMinutes(bodyText);
          outcomes.push({
            task,
            result: {
              status: 'cooldown',
              cooldownMinutes: detectedMinutes,
              message: detectedMinutes
                ? `Cooldown active (~${detectedMinutes}m remaining).`
                : 'Cooldown active; rotating to next item.',
            },
          });
          continue;
        }

        outcomes.push({
          task,
          result: {
            status: 'ready',
            message: `Available for review (${task.platform} / ${task.serviceType}).`,
          },
        });
      } catch (err) {
        outcomes.push({
          task,
          result: {
            status: 'error',
            message: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        });
      } finally {
        await page.close();
      }
    }
  } finally {
    if (browser) {
      await browser.close();
    }
  }

  return outcomes;
}
