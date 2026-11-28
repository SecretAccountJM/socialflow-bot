import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { afterEach, expect, it, vi } from 'vitest';
import { attemptPage, classifyFailure, turnstileCode } from '../src/lib/diagnostics.js';
import { notifyOnce } from '../src/lib/telegram.js';

const dirs: string[] = [];
async function dataDir() {
  const dir = await mkdtemp(join(tmpdir(), 'zefame-diagnostics-'));
  dirs.push(dir);
  vi.stubEnv('MONITOR_DATA_DIR', dir);
  return dir;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it('classifies verification, timeout, transport failure and unexpected exceptions', () => {
  expect(turnstileCode('[Cloudflare Turnstile] Error: 600010.')).toBe('600010');
  expect(turnstileCode('a price of 600010')).toBeUndefined();
  expect(classifyFailure(Object.assign(new Error('locator timed out'), { name: 'TimeoutError' })).kind).toBe('timeout');
  expect(classifyFailure(new Error('page.goto: net::ERR_NAME_NOT_RESOLVED')).kind).toBe('network');
  expect(classifyFailure(new Error('something else')).kind).toBe('unexpected');
});

it('keeps structured browser evidence and takes a screenshot before cleanup', async () => {
  const dir = await dataDir();
  const page = Object.assign(new EventEmitter(), { screenshot: vi.fn().mockResolvedValue(Buffer.alloc(0)) });
  const outcome = await attemptPage(page as unknown as Page, async () => {
    page.emit('console', { type: () => 'error', text: () => '[Cloudflare Turnstile] Error: 600010.' });
    page.emit('requestfailed', {
      url: () => 'https://zefame.com/test?secret=hidden',
      method: () => 'GET', resourceType: () => 'document', failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }),
    });
    return { status: 'blocked_captcha', message: 'Manual verification required.' };
  }, 'attempt-1');
  expect(outcome).toMatchObject({ status: 'blocked_captcha', turnstileCode: '600010' });
  expect(page.screenshot).toHaveBeenCalledOnce();
  expect(outcome.screenshot).toMatch(/error-.*\.png$/);
  const log = await readFile(join(dir, 'events.jsonl'), 'utf8');
  expect(log).toContain('"event":"browser.request_failed"');
  expect(log).toContain('"event":"browser.console_error"');
  expect(log).toContain('"timestamp":');
  expect(log).not.toContain('secret=hidden');
});

it('does not turn an unconfirmed result into success and survives screenshot failure', async () => {
  await dataDir();
  const page = Object.assign(new EventEmitter(), { screenshot: vi.fn().mockRejectedValue(new Error('Target closed')) });
  const result = await attemptPage(page as unknown as Page, async () => {
    throw Object.assign(new Error('Confirmation timed out'), { name: 'TimeoutError' });
  }, 'attempt-2');
  expect(result).toMatchObject({ status: 'error', failureKind: 'timeout' });
  expect(result.screenshot).toBeUndefined();
});

it('deduplicates terminal Telegram notifications across calls and isolates transport failure', async () => {
  await dataDir();
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'mock-token');
  vi.stubEnv('TELEGRAM_ALLOWED_USER_ID', '1');
  const send = vi.fn().mockResolvedValueOnce(new Response('{"ok":true}')).mockRejectedValueOnce(new Error('socket closed'));
  vi.stubGlobal('fetch', send);
  const messages = await Promise.all([notifyOnce('confirmed-1', 'Confirmed'), notifyOnce('confirmed-1', 'Confirmed')]);
  expect(messages).toContain(true);
  expect(await notifyOnce('confirmed-1', 'Confirmed')).toBe(true);
  expect(await notifyOnce('network-2', 'Network failure')).toBe(false);
  expect(await notifyOnce('network-2', 'Network failure')).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
});

it('sends an error screenshot as one Telegram notification', async () => {
  const dir = await dataDir();
  vi.stubEnv('TELEGRAM_BOT_TOKEN', 'mock-token');
  vi.stubEnv('TELEGRAM_ALLOWED_USER_ID', '1');
  vi.stubEnv('MONITOR_TELEGRAM_SCREENSHOTS', 'true');
  const send = vi.fn().mockImplementation(async () => new Response('{"ok":true}'));
  vi.stubGlobal('fetch', send);
  const screenshot = join(dir, 'error.png');
  await writeFile(screenshot, Buffer.from('test image'));
  expect(await notifyOnce('verification-1', 'Manual verification required', screenshot)).toBe(true);
  expect(await notifyOnce('verification-1', 'Manual verification required', screenshot)).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  const [[url, options]] = send.mock.calls;
  expect(url).toMatch(/\/sendPhoto$/);
  expect(options.body).toBeInstanceOf(FormData);
  expect((options.body as FormData).get('caption')).toBe('Manual verification required');
});

