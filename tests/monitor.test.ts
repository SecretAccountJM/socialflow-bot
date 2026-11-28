import { describe, expect, it } from 'vitest';
import { classifyPageText } from '../src/lib/monitor.js';

describe('classifyPageText', () => {
  it('does NOT trigger false daily_limit on FAQ text containing "without daily limit" or "24 hours"', () => {
    const faqBody =
      'With our free service, you can get TikTok views every hour without daily limit. ' +
      'Delivery starts within 24 hours. Please wait for the countdown to finish to get the service.';

    const result = classifyPageText(faqBody, 'tiktok', 'views');
    expect(result.status).toBe('ready');
  });

  it('detects real daily limit messages', () => {
    const result = classifyPageText(
      'You have reached the daily limit. Come back tomorrow!',
      'tiktok',
      'views'
    );
    expect(result.status).toBe('daily_limit');
    expect(result.cooldownMinutes).toBe(24 * 60);
  });

  it('detects real cooldown messages with minutes/seconds', () => {
    const result = classifyPageText(
      'Delivery can take 24 hours. Please wait 14m 30s before using this service again. Try in 3 minutes in the FAQ.',
      'tiktok',
      'views'
    );
    expect(result.status).toBe('cooldown');
    expect(result.cooldownMinutes).toBe(15);
    expect(classifyPageText('Cooldown:14m30s', 'tiktok', 'views').cooldownMinutes).toBe(15);
  });

  it('stops immediately when CAPTCHA or Cloudflare challenge is present', () => {
    const result = classifyPageText(
      'Just a moment... Verify you are human to continue.',
      'tiktok',
      'views'
    );
    expect(result.status).toBe('blocked_captcha');
  });
});
