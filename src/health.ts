import 'dotenv/config';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { logEvent, safeText } from './lib/diagnostics.js';

const run = promisify(execFile);

async function clockStatus(): Promise<{ synchronized: boolean | null; source: string }> {
  if (process.platform !== 'linux') return { synchronized: null, source: 'Linux clock checks unavailable' };
  try {
    const { stdout } = await run('timedatectl', ['show', '--property=NTPSynchronized', '--value'],
      { timeout: 3000 });
    if (/^(yes|no)$/.test(stdout.trim())) {
      return { synchronized: stdout.trim() === 'yes', source: 'timedatectl' };
    }
  } catch {
    // Linux containers and non-systemd VPS installations may use chrony.
  }
  try {
    const { stdout } = await run('chronyc', ['tracking'], { timeout: 3000 });
    const leap = stdout.match(/^Leap status\s*:\s*(.+)$/im)?.[1].trim();
    if (leap) return { synchronized: leap === 'Normal', source: 'chronyc' };
  } catch {
    // Lack of an available clock service is a distinct health condition.
  }
  return { synchronized: null, source: 'No clock status available' };
}

async function browserStatus(): Promise<{ ok: boolean; version?: string; error?: string }> {
  try {
    const browser = await chromium.launch({ headless: true, timeout: 10_000 });
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>Browser ready</h1>', { timeout: 5000 });
      await page.getByRole('heading', { name: 'Browser ready' }).waitFor({ timeout: 5000 });
      return { ok: true, version: browser.version() };
    } finally {
      await browser.close();
    }
  } catch (error) {
    return { ok: false, error: safeText(error) };
  }
}

const [browser, clock] = await Promise.all([browserStatus(), clockStatus()]);
const telegramConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_ALLOWED_USER_ID);
const ready = browser.ok && telegramConfigured && (process.platform !== 'linux' || clock.synchronized === true);
const require = createRequire(import.meta.url);
logEvent('vps.health', {
  ready, platform: process.platform, arch: process.arch, node: process.version,
  playwright: require('playwright/package.json').version, browser, clock, telegramConfigured,
});
if (!ready) process.exitCode = 1;
