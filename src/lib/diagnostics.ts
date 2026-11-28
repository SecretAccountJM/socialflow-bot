import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Page } from 'playwright';
import type { CheckResult, FailureKind } from '../types.js';

export function dataDirectory(): string {
  return resolve(process.env.MONITOR_DATA_DIR || '.monitor-data');
}

export function safeText(value: unknown): string {
  let text = stripVTControlCharacters(value instanceof Error ? value.message : String(value));
  for (const name of ['TELEGRAM_BOT_TOKEN', 'SUPABASE_SERVICE_ROLE_KEY', 'GITHUB_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'ZEFAME_API_KEY']) {
    const secret = process.env[name];
    if (secret) text = text.replaceAll(secret, '[redacted]');
  }
  return text.replace(/https?:\/\/[^\s<>"']+/gi, url => {
    try { return new URL(url).origin; } catch { return '[url]'; }
  }).replace(/\b(Bearer\s+|(?:token|password|secret|cookie)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]').slice(0, 600);
}

export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields });
  console.log(line);
  try {
    const dir = dataDirectory();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, 'events.jsonl'), line + '\n', { mode: 0o600 });
  } catch (error) {
    console.error('Could not write diagnostic log:', safeText(error));
  }
}

export function turnstileCode(message: string): string | undefined {
  return /(?:cloudflare\s+)?turnstile\]?[^\n\d]{0,60}(\d{6})(?!\d)/i.exec(message)?.[1];
}

export function classifyFailure(error: unknown): { kind: FailureKind; message: string } {
  const detail = safeText(error);
  const errorName = error instanceof Error ? error.name : '';
  if (errorName === 'TimeoutError' || /\b(?:timed out|timeout)\b/i.test(detail)) {
    return { kind: 'timeout', message: detail };
  }
  if (/net::ERR_|\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EHOSTUNREACH)\b|fetch failed/i.test(detail)) {
    return { kind: 'network', message: detail };
  }
  return { kind: 'unexpected', message: detail };
}

export function pageHttpIssue(status: number, retryAfter?: string): CheckResult | undefined {
  if (status === 401 || status === 403) {
    return { status: 'blocked_captcha', message: 'Provider denied access to the service page.' };
  }
  if (status === 429) {
    const seconds = retryAfter && /^\d+$/.test(retryAfter)
      ? Number(retryAfter)
      : (Date.parse(retryAfter ?? '') - Date.now()) / 1000;
    return {
      status: 'cooldown',
      cooldownMinutes: Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds / 60)) : undefined,
      message: 'Provider rate-limited the service page (HTTP 429).',
    };
  }
  if (status >= 400) {
    return {
      status: 'error', failureKind: status >= 500 ? 'network' : 'unexpected',
      message: `Service page returned HTTP ${status}.`,
    };
  }
}

export interface BrowserEvidence {
  turnstileCode?: string;
  verificationFailed?: boolean;
  serviceNetworkFailed?: boolean;
}

function isServiceRequest(page: Page, url: string, type: string): boolean {
  if (type === 'document') return true;
  if (type !== 'xhr' && type !== 'fetch') return false;
  try {
    return new URL(url).origin === new URL(page.url()).origin;
  } catch {
    return false;
  }
}

function observePage(page: Page, attemptId: string): BrowserEvidence {
  const evidence: BrowserEvidence = {};
  page.on('console', message => {
    const text = safeText(message.text());
    const code = turnstileCode(text);
    if (code) evidence.turnstileCode = code;
    if (code || /turnstile verification failed/i.test(text)) evidence.verificationFailed = true;
    if (message.type() === 'error' || code) {
      logEvent('browser.console_error', { attemptId, message: text, turnstileCode: code });
    }
  });
  page.on('pageerror', error => logEvent('browser.page_error', { attemptId, message: safeText(error) }));
  page.on('requestfailed', request => {
    const type = request.resourceType();
    const reason = safeText(request.failure()?.errorText ?? 'unknown');
    if (!/ERR_ABORTED/.test(reason) && isServiceRequest(page, request.url(), type)) {
      evidence.serviceNetworkFailed = true;
    }
    logEvent('browser.request_failed', {
      attemptId, url: safeText(request.url()), method: request.method(), type, reason,
    });
  });
  page.on('response', response => {
    if (response.status() < 400) return;
    if (response.status() >= 500 && isServiceRequest(page, response.url(), response.request().resourceType())) {
      evidence.serviceNetworkFailed = true;
    }
    logEvent('browser.http_error', {
      attemptId, url: safeText(response.url()), method: response.request().method(), status: response.status(),
    });
  });
  return evidence;
}

export async function attemptPage(
  page: Page,
  operation: (evidence: BrowserEvidence) => Promise<CheckResult>,
  attemptId = randomUUID().toString()
): Promise<CheckResult> {
  const evidence = observePage(page, attemptId);
  let result: CheckResult;
  try {
    result = await operation(evidence);
  } catch (error) {
    const failure = classifyFailure(error);
    result = { status: 'error', failureKind: failure.kind, message: failure.message };
  }

  if (evidence.verificationFailed && result.status !== 'blocked_captcha' && !result.confirmed &&
      (result.status === 'error' || result.status === 'ready')) {
    result = { status: 'blocked_captcha', message: 'Zefame Turnstile verification failed. Manual verification is required.' };
  }
  if (result.status === 'blocked_captcha') result.turnstileCode = evidence.turnstileCode;
  if (result.status === 'error' && result.failureKind === 'unexpected' && evidence.serviceNetworkFailed) {
    result.failureKind = 'network';
  }

  if (result.status === 'error' || result.status === 'blocked_captcha') {
    const dir = join(dataDirectory(), 'screenshots');
    const screenshot = join(dir, 'error-' + randomUUID() + '.png');
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      await page.screenshot({ path: screenshot, timeout: 5000 });
      result.screenshot = screenshot;
    } catch (error) {
      logEvent('browser.screenshot_failed', { attemptId, message: safeText(error) });
    }
  }
  logEvent('browser.attempt_finished', {
    attemptId, status: result.status, confirmed: result.confirmed === true, failureKind: result.failureKind,
    turnstileCode: result.turnstileCode, screenshot: result.screenshot, message: safeText(result.message),
  });
  return result;
}

export function failureLabel(result: CheckResult): string {
  if (result.status === 'blocked_captcha') return 'Manual verification required';
  if (result.failureKind === 'timeout') return 'Timeout';
  if (result.failureKind === 'network') return 'Network failure';
  return 'Unexpected error';
}
