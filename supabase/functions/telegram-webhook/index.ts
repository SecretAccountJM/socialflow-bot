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

const UNCONFIRMED = 'Submission outcome unknown. Check the request before resuming.';
const REVIEWABLE_HOLDS = [UNCONFIRMED + ' Telegram notified.', UNCONFIRMED + ' Alert recorded.'];
const MANUAL_CONFIRMATION = 'Zefame accepted the request (manually verified).';

const PLATFORM_SERVICES: Record<string, string[]> = {
  instagram: ['likes', 'views', 'followers', 'story_views'],
  youtube: ['views', 'likes', 'subscribers'],
  facebook: ['views', 'reactions', 'followers'],
  tiktok: ['views', 'likes', 'shares', 'saves', 'followers'],
};

function formatRemaining(cooldownUntil: string | null): string {
  if (!cooldownUntil) return '';
  const diffMs = Date.parse(cooldownUntil) - Date.now();
  if (Number.isNaN(diffMs) || diffMs <= 0) return '';
  const totalMins = Math.ceil(diffMs / 60_000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return hours > 0 ? `${hours}h ${mins}m left` : `${mins}m left`;
}

function detectPlatform(url: string): 'youtube' | 'facebook' | 'instagram' | 'tiktok' | null {
  const lower = url.toLowerCase();
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'youtube';
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'facebook';
  if (lower.includes('instagram.com')) return 'instagram';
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
        '• Paste any YT / FB / IG / TikTok video link directly to add it to queue.',
        '• /addaccount <youtube|facebook|instagram|tiktok> <label> <profile_url>',
        '  Example: /addaccount facebook FB1 https://facebook.com/yourpage',
        '• /add <video_url> [account_label]',
        '• /status [account_no_or_label] — check done vs pending per service',
        '  Example: /status 1  or  /status FB1',
        '• /holds — show requests waiting for manual review',
        '• /confirm <request_id> — record a verified Zefame success',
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

  if (text === '/holds') {
    // This command includes links from the private service queue.
    if (!TELEGRAM_ALLOWED_USER_ID || userId !== TELEGRAM_ALLOWED_USER_ID || message.chat.type !== 'private') {
      return new Response('OK', { status: 200 });
    }
    const { data, error } = await db.from('service_states')
      .select('id,platform,service_type,accounts(label,profile_url),videos(url)')
      .in('last_message', REVIEWABLE_HOLDS)
      .order('last_checked_at', { ascending: false }).limit(10);
    if (error) {
      await reply(chatId, 'Could not load the requests on hold.');
      return new Response('OK', { status: 200 });
    }
    if (!data?.length) {
      await reply(chatId, 'Walang request na naghihintay ng manual review.');
      return new Response('OK', { status: 200 });
    }
    await reply(chatId, 'I-check muna kung tinanggap na ang dating request. Gamitin lang ang /confirm kapag verified ang Success. Kung hindi matiyak ang dating resulta, hayaan itong naka-hold.');
    for (const row of data) {
      const account = Array.isArray(row.accounts) ? row.accounts[0] : row.accounts;
      const video = Array.isArray(row.videos) ? row.videos[0] : row.videos;
      const servicePage = row.platform === 'tiktok' && ['likes', 'shares'].includes(row.service_type)
        ? 'Service: https://zefame.com/en/free-tiktok-' + row.service_type
        : '';
      await reply(chatId, [
        `⚠️ ${account?.label ?? row.platform} • ${row.service_type}`,
        video?.url ?? account?.profile_url ?? '',
        servicePage,
        `/confirm ${row.id}`,
      ].filter(Boolean).join('\n'));
    }
    return new Response('OK', { status: 200 });
  }

  if (/^\/confirm(?:\s|$)/.test(text)) {
    if (!TELEGRAM_ALLOWED_USER_ID || userId !== TELEGRAM_ALLOWED_USER_ID || message.chat.type !== 'private') {
      return new Response('OK', { status: 200 });
    }
    const id = text.split(/\s+/)[1] ?? '';
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      await reply(chatId, 'Gamitin ang /holds at kopyahin ang /confirm command ng verified request.');
      return new Response('OK', { status: 200 });
    }
    const now = new Date().toISOString();
    const { data, error } = await db.from('service_states')
      .update({ status: 'ready', last_message: MANUAL_CONFIRMATION, last_checked_at: now, updated_at: now })
      .eq('id', id).in('last_message', REVIEWABLE_HOLDS).select('id').maybeSingle();
    await reply(chatId, error
      ? 'Could not record the confirmation.'
      : data
        ? '✅ Na-record ang manual confirmation. Hindi na awtomatikong uulitin ang request na ito.'
        : 'Walang matching request na naka-hold. I-check ang /holds.');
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
      await reply(chatId, 'Usage: /addaccount <youtube|facebook|instagram|tiktok> <label> <profile_url>');
      return new Response('OK', { status: 200 });
    }
    const platform = parts[1].toLowerCase();
    const label = parts[2];
    const profileUrl = parts[3];

    if (!['youtube', 'facebook', 'instagram', 'tiktok'].includes(platform)) {
      await reply(chatId, 'Platform must be: youtube, facebook, instagram, or tiktok.');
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

  if (
    text.startsWith('/status') ||
    text.startsWith('/checkstatus') ||
    text.startsWith('/checkstatues')
  ) {
    const queryArg = text.split(/\s+/).slice(1).join(' ').trim();
    const [{ data: accounts }, { data: videos }, { data: states }] = await Promise.all([
      db.from('accounts').select('*').order('platform').order('sort_order'),
      db.from('videos').select('*').eq('enabled', true),
      db.from('service_states').select('*'),
    ]);

    const allAccounts = accounts ?? [];
    if (allAccounts.length === 0) {
      await reply(chatId, '⚠️ Wala pang accounts. Gumamit muna ng /addaccount.');
      return new Response('OK', { status: 200 });
    }

    let selected = allAccounts;
    if (queryArg) {
      const asIndex = Number.parseInt(queryArg.replace(/^account\s*/i, ''), 10);
      if (!Number.isNaN(asIndex) && asIndex >= 1 && asIndex <= allAccounts.length) {
        selected = [allAccounts[asIndex - 1]];
      } else {
        const lower = queryArg.toLowerCase();
        selected = allAccounts.filter(
          (a) => a.label.toLowerCase() === lower || a.platform.toLowerCase() === lower
        );
      }
      if (selected.length === 0) {
        await reply(
          chatId,
          `❌ Walang mahanap na account para sa "${queryArg}".\nSubukan: /status 1 o /status`
        );
        return new Response('OK', { status: 200 });
      }
    }

    const blocks: string[] = [];
    for (const acc of selected) {
      const accNum = allAccounts.findIndex((a) => a.id === acc.id) + 1;
      const accVideos = (videos ?? []).filter((v) => v.account_id === acc.id);
      const accStates = (states ?? []).filter((s) => s.account_id === acc.id);
      const services = PLATFORM_SERVICES[acc.platform] ?? ['views', 'likes', 'followers'];

      let doneCount = 0;
      let pendingCount = 0;
      const svcLines: string[] = [];

      for (const svc of services) {
        const matching = accStates.filter((s) => s.service_type === svc);
        // Pick most recent state for this service
        matching.sort((a, b) => Date.parse(b.updated_at ?? '0') - Date.parse(a.updated_at ?? '0'));
        const latest = matching[0];
        const remaining = formatRemaining(latest?.cooldown_until ?? null);

        if (!latest) {
          pendingCount++;
          svcLines.push(`  ⚪ ${svc}: Pending (hindi pa na-check)`);
        } else if (latest.last_message?.startsWith('Zefame accepted ')) {
          doneCount++;
          svcLines.push(`  ✅ ${svc}: Confirmed${remaining ? ` (cooldown ${remaining})` : ''}`);
        } else if (latest.last_message?.startsWith('Submission outcome unknown.')) {
          pendingCount++;
          svcLines.push(`  ⚠️ ${svc}: Service on hold (confirmation missing)`);
        } else if (latest.status === 'blocked_captcha') {
          pendingCount++;
          svcLines.push(`  🛑 ${svc}: Paused (CAPTCHA${remaining ? `, ${remaining}` : ''})`);
        } else if (remaining) {
          pendingCount++;
          const tag = latest.status === 'daily_limit' ? 'Daily limit' : 'Waiting';
          svcLines.push(`  ⏳ ${svc}: ${tag} (${remaining})`);
        } else {
          pendingCount++;
          svcLines.push(`  🟡 ${svc}: Ready / Pending next run`);
        }
      }

      blocks.push(
        [
          `📊 Account #${accNum} — ${acc.label} (${acc.platform.toUpperCase()})`,
          `🎬 Videos: ${accVideos.length} | ✅ Done: ${doneCount} | 🟡 Pending: ${pendingCount}`,
          ...svcLines,
        ].join('\n')
      );
    }

    await reply(chatId, blocks.join('\n\n'));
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
      await reply(chatId, '❌ Supported links: YouTube, Facebook, Instagram, or TikTok.');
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
