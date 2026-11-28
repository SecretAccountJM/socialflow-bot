import { createHash } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory, logEvent, safeText } from './diagnostics.js';

class TelegramRejection extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

async function telegramRequest(token: string, method: 'sendMessage' | 'sendPhoto', body: string | FormData): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: typeof body === 'string' ? { 'content-type': 'application/json' } : undefined,
    body,
  });

  if (!res.ok) {
    // A 5xx response or a transport failure may be ambiguous; don't blindly resend.
    if (res.status < 500) throw new TelegramRejection(`Telegram rejected the message (HTTP ${res.status}).`, res.status);
    throw new Error(`Telegram delivery unconfirmed (HTTP ${res.status}).`);
  }
  const payload = await res.json() as { ok?: boolean };
  if (payload.ok === false) throw new TelegramRejection('Telegram rejected the message.', res.status);
  if (payload.ok !== true) throw new Error('Telegram delivery unconfirmed.');
}

export async function sendTelegramMessage(text: string, screenshot?: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_ALLOWED_USER_ID;

  if (!token || !chatId) {
    logEvent('telegram.not_configured');
    return false;
  }

  if (screenshot && process.env.MONITOR_TELEGRAM_SCREENSHOTS === 'true') {
    const photo = await readFile(screenshot).catch(error => {
      logEvent('telegram.attachment_unavailable', { message: safeText(error) });
    });
    if (photo) {
      const form = new FormData();
      form.set('chat_id', chatId);
      form.set('caption', Array.from(text).slice(0, 1024).join(''));
      form.set('photo', new Blob([new Uint8Array(photo)], { type: 'image/png' }), 'error.png');
      try {
        await telegramRequest(token, 'sendPhoto', form);
        return true;
      } catch (error) {
        // Only fall back to text if Telegram explicitly rejected the attachment.
        if (!(error instanceof TelegramRejection) || ![200, 400, 413].includes(error.status ?? 0)) throw error;
        logEvent('telegram.photo_rejected', { status: error.status });
      }
    }
  }
  await telegramRequest(token, 'sendMessage', JSON.stringify({
    chat_id: chatId, text, disable_web_page_preview: true,
  }));
  return true;
}

/** Stable keys prevent repeated sends on the same host, including after a restart. */
export async function notifyOnce(key: string, text: string, screenshot?: string): Promise<boolean> {
  const dir = join(dataDirectory(), 'notifications');
  const id = createHash('sha256').update(key).digest('hex');
  const marker = join(dir, id);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const handle = await open(marker, 'wx', 0o600).catch(error => {
      if (error.code === 'EEXIST') return undefined;
      throw error;
    });
    if (!handle) return await readFile(marker, 'utf8') === 'sent';
    try {
      if (!await sendTelegramMessage(text, screenshot)) {
        await unlink(marker);
        return false;
      }
      await handle.writeFile('sent', 'utf8');
      logEvent('telegram.sent', { id });
      return true;
    } catch (error) {
      if (error instanceof TelegramRejection) await unlink(marker);
      throw error;
    } finally {
      await handle.close();
    }
  } catch (error) {
    logEvent('telegram.failed', { id, message: safeText(error) });
    return false;
  }
}
