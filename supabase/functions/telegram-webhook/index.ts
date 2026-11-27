// Supabase Edge Function (Deno) — 24/7 Telegram Bot Webhook (₱0/month)
// Deploy with: supabase functions deploy telegram-webhook --no-verify-jwt

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const TELEGRAM_BOT_TOKEN = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? '';
const TELEGRAM_ALLOWED_USER_ID = Deno.env.get('TELEGRAM_ALLOWED_USER_ID') ?? '';
const TELEGRAM_WEBHOOK_SECRET = Deno.env.get('TELEGRAM_WEBHOOK_SECRET') ?? '';
const GITHUB_TOKEN = Deno.env.get('GITHUB_TOKEN') ?? '';
const GITHUB_REPO = Deno.env.get('GITHUB_REPO') ?? '';

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

function detectPlatform(url: string): 'youtube' | 'facebook' | 'tiktok' | null {
  const lower = url.toLowerCase();
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'youtube';
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'facebook';
  if (lower.includes('tiktok.com')) return 'tiktok';
  return null;
}

async function reply(chatId: number | string, text: string) {
  await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });
}

async function triggerGitHubCheck(): Promise<boolean> {
  if (!GITHUB_TOKEN || !GITHUB_REPO) return false;
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/monitor.yml/dispatches`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${GITHUB_TOKEN}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main', inputs: { force: 'true' } }),
    }
  );
  return res.ok;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response('OK', { status: 200 });
  }

  if (TELEGRAM_WEBHOOK_SECRET) {
    const headerSecret = req.headers.get('x-telegram-bot-api-secret-token');
    if (headerSecret !== TELEGRAM_WEBHOOK_SECRET) {
      return new Response('Unauthorized', { status: 401 });
    }
  }

  const update = await req.json().catch(() => null);
  const message = update?.message;
  if (!message?.text || !message?.from?.id) {
    return new Response('OK', { status: 200 });
  }

  const userId = String(message.from.id);
  const chatId = message.chat.id;

  // Private lock: ignore messages from anyone else
  if (TELEGRAM_ALLOWED_USER_ID && userId !== TELEGRAM_ALLOWED_USER_ID) {
    return new Response('OK', { status: 200 });
  }

  const text: string = message.text.trim();

  if (text === '/start' || text === '/help') {
    await reply(
      chatId,
      [
        '🤖 SocialFlow Bot Commands:',
        '',
        '• Paste any YT / FB / TikTok video link directly to add it to queue.',
        '• /addaccount <youtube|facebook|tiktok> <label> <profile_url>',
        '  Example: /addaccount facebook FB1 https://facebook.com/yourpage',
        '• /add <video_url> [account_label]',
        '• /list — show accounts, videos, and cooldowns',
        '• /remove <video_id_prefix> — remove a video',
        '• /check — run check immediately via GitHub Actions',
        '• /pause | /resume — toggle auto-checks',
      ].join('\n')
    );
    return new Response('OK', { status: 200 });
  }

  if (text === '/pause' || text === '/resume') {
    const enabled = text === '/resume';
    await db
      .from('bot_settings')
      .update({ auto_check_enabled: enabled, updated_at: new Date().toISOString() })
      .eq('id', 1);
    await reply(chatId, enabled ? '▶️ Auto-check RESUMED.' : '⏸️ Auto-check PAUSED.');
    return new Response('OK', { status: 200 });
  }

  if (text === '/check') {
    const triggered = await triggerGitHubCheck();
    await reply(
      chatId,
      triggered
        ? '🚀 Triggered immediate check on GitHub Actions! Wait ~1–2 mins for results.'
        : '⚠️ GITHUB_TOKEN or GITHUB_REPO is not configured in Supabase secrets.'
    );
    return new Response('OK', { status: 200 });
  }

  if (text.startsWith('/addaccount')) {
    const parts = text.split(/\s+/);
    if (parts.length < 4) {
      await reply(chatId, 'Usage: /addaccount <youtube|facebook|tiktok> <label> <profile_url>');
      return new Response('OK', { status: 200 });
    }
    const platform = parts[1].toLowerCase();
    const label = parts[2];
    const profileUrl = parts[3];

    if (!['youtube', 'facebook', 'tiktok'].includes(platform)) {
      await reply(chatId, 'Platform must be: youtube, facebook, or tiktok.');
      return new Response('OK', { status: 200 });
    }

    const { count } = await db
      .from('accounts')
      .select('*', { count: 'exact', head: true })
      .eq('platform', platform);

    const { error } = await db.from('accounts').insert({
      platform,
      label,
      profile_url: profileUrl,
      sort_order: (count ?? 0) + 1,
      auto_discover: true,
      enabled: true,
    });

    await reply(
      chatId,
      error
        ? `❌ Could not add account: ${error.message}`
        : `✅ Added account #${(count ?? 0) + 1}: ${label} (${platform})\nAuto-discover: ON`
    );
    return new Response('OK', { status: 200 });
  }

  if (text === '/list') {
    const [{ data: accounts }, { data: videos }, { data: states }] = await Promise.all([
      db.from('accounts').select('*').order('platform').order('sort_order'),
      db.from('videos').select('*').order('created_at', { ascending: false }).limit(20),
      db.from('service_states').select('*'),
    ]);

    const accLines = (accounts ?? []).map(
      (a) => `• [${a.platform}] #${a.sort_order} ${a.label} (${a.enabled ? 'ON' : 'OFF'})`
    );
    const vidLines = (videos ?? []).map(
      (v) => `• \`${v.id.slice(0, 8)}\` [${v.platform}] ${v.url}`
    );
    const activeCooldowns = (states ?? []).filter(
      (s) => s.cooldown_until && Date.parse(s.cooldown_until) > Date.now()
    );

    await reply(
      chatId,
      [
        `👤 Accounts (${accLines.length}):`,
        accLines.length ? accLines.join('\n') : '  (none yet — use /addaccount)',
        '',
        `🎬 Videos (${vidLines.length}):`,
        vidLines.length ? vidLines.join('\n') : '  (none yet — paste a link)',
        '',
        `⏳ Active cooldowns: ${activeCooldowns.length}`,
      ].join('\n')
    );
    return new Response('OK', { status: 200 });
  }

  if (text.startsWith('/remove')) {
    const prefix = text.split(/\s+/)[1]?.trim();
    if (!prefix) {
      await reply(chatId, 'Usage: /remove <first-8-chars-of-video-id>');
      return new Response('OK', { status: 200 });
    }
    const { data: videos } = await db.from('videos').select('id, url');
    const match = (videos ?? []).find((v) => v.id.startsWith(prefix));
    if (!match) {
      await reply(chatId, `❌ No video found matching "${prefix}".`);
      return new Response('OK', { status: 200 });
    }
    await db.from('videos').delete().eq('id', match.id);
    await reply(chatId, `🗑️ Removed video:\n${match.url}`);
    return new Response('OK', { status: 200 });
  }

  // Handle `/add <url> [account_label]` or direct pasted URL
  const urlMatch = text.match(/https?:\/\/\S+/);
  if (urlMatch) {
    const videoUrl = urlMatch[0];
    const platform = detectPlatform(videoUrl);
    if (!platform) {
      await reply(chatId, '❌ Supported links: YouTube, Facebook, or TikTok.');
      return new Response('OK', { status: 200 });
    }

    const parts = text.split(/\s+/);
    const requestedLabel = text.startsWith('/add') ? parts[2] : undefined;

    let accountQuery = db
      .from('accounts')
      .select('*')
      .eq('platform', platform)
      .order('sort_order', { ascending: true });

    if (requestedLabel) {
      accountQuery = accountQuery.ilike('label', requestedLabel);
    }

    const { data: matchedAccounts } = await accountQuery;
    const account = matchedAccounts?.[0];

    if (!account) {
      await reply(
        chatId,
        `⚠️ No ${platform} account saved yet. Add one first:\n/addaccount ${platform} ${platform.toUpperCase()}1 <profile_url>`
      );
      return new Response('OK', { status: 200 });
    }

    const { error } = await db.from('videos').upsert(
      {
        account_id: account.id,
        platform,
        url: videoUrl,
        source: 'manual',
        enabled: true,
      },
      { onConflict: 'url' }
    );

    await reply(
      chatId,
      error
        ? `❌ Failed to save video: ${error.message}`
        : `✅ Saved to queue under ${account.label} (${platform})!\n${videoUrl}`
    );
    return new Response('OK', { status: 200 });
  }

  await reply(chatId, 'Send a video URL or type /help to see commands.');
  return new Response('OK', { status: 200 });
});
