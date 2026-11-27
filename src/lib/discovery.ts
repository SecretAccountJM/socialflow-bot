import { chromium, type Browser } from 'playwright';
import type { Account, DiscoveredVideo, Platform } from '../types.js';

/**
 * Extracts video entries from an official YouTube Atom RSS feed XML.
 */
export function parseYouTubeRssXml(xml: string, limit = 10): DiscoveredVideo[] {
  const results: DiscoveredVideo[] = [];
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
  let match: RegExpExecArray | null;

  while ((match = entryRegex.exec(xml)) !== null && results.length < limit) {
    const entry = match[1];
    const videoIdMatch = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    const titleMatch = entry.match(/<title>([^<]+)<\/title>/);

    if (videoIdMatch?.[1]) {
      results.push({
        url: `https://www.youtube.com/watch?v=${videoIdMatch[1].trim()}`,
        title: titleMatch?.[1]?.trim() ?? null,
      });
    }
  }

  return results;
}

/**
 * Extracts TikTok handle (e.g. `@nueral.narrative`) from a profile URL.
 */
export function extractTikTokHandle(profileUrl: string): string | null {
  const match = profileUrl.match(/tiktok\.com\/(@[^/?#]+)/i);
  return match?.[1] ?? null;
}

/**
 * Extracts public video URLs from raw HTML, embedded hydration JSON, or links for a given platform.
 */
export function extractPublicVideoLinks(
  platform: Platform,
  html: string,
  limit = 10,
  profileUrl?: string
): DiscoveredVideo[] {
  const seen = new Set<string>();
  const results: DiscoveredVideo[] = [];

  const pushUnique = (rawUrl: string) => {
    const cleanUrl = rawUrl.replace(/\/$/, '');
    if (!seen.has(cleanUrl) && results.length < limit) {
      seen.add(cleanUrl);
      results.push({ url: cleanUrl, title: null });
    }
  };

  let regex: RegExp;
  if (platform === 'tiktok') {
    regex = /https?:\/\/(?:www\.)?tiktok\.com\/@[^/"'\s\\]+\/video\/\d+/g;
  } else if (platform === 'instagram') {
    regex = /https?:\/\/(?:www\.)?instagram\.com\/(?:reel|p)\/[\w-]+\/?/g;
  } else if (platform === 'facebook') {
    regex = /https?:\/\/(?:www\.)?facebook\.com\/(?:reel\/\d+|[^/"'\s\\]+\/videos\/\d+|watch\/\?v=\d+)/g;
  } else {
    regex = /https?:\/\/(?:www\.)?youtube\.com\/(?:watch\?v=[\w-]{11}|shorts\/[\w-]{11})/g;
  }

  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null && results.length < limit) {
    pushUnique(match[0]);
  }

  // TikTok fallback: parse video IDs from embedded hydration JSON (`"id":"74..."` / `"aweme_id":"74..."`)
  if (platform === 'tiktok' && results.length < limit && profileUrl) {
    const handle = extractTikTokHandle(profileUrl);
    if (handle) {
      const idRegex = /"(?:aweme_id|itemId|videoId|id)"\s*:\s*"(\d{15,22})"/g;
      let idMatch: RegExpExecArray | null;
      while ((idMatch = idRegex.exec(html)) !== null && results.length < limit) {
        pushUnique(`https://www.tiktok.com/${handle}/video/${idMatch[1]}`);
      }
    }
  }

  return results;
}

/**
 * Filters out already-saved video URLs so auto-discovery never creates duplicates.
 */
export function filterNewVideos(
  discovered: DiscoveredVideo[],
  existingUrls: Iterable<string>
): DiscoveredVideo[] {
  const existing = new Set(Array.from(existingUrls, (u) => normalizeUrl(u)));
  const uniqueNew: DiscoveredVideo[] = [];
  const seenBatch = new Set<string>();

  for (const item of discovered) {
    const norm = normalizeUrl(item.url);
    if (!existing.has(norm) && !seenBatch.has(norm)) {
      seenBatch.add(norm);
      uniqueNew.push({ ...item, url: norm });
    }
  }

  return uniqueNew;
}

export function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    url.hash = '';
    for (const param of [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'si',
      'is_from_webapp',
      'sender_device',
      '_r',
      '_t',
    ]) {
      url.searchParams.delete(param);
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return raw.trim().replace(/\/$/, '');
  }
}

/**
 * Discovers public videos for a tracked account.
 * 1. YouTube: Official Atom RSS feed (fast HTTP, no browser needed).
 * 2. TikTok / Facebook: Fast HTTP + hydration JSON first; if JS-rendered and returns 0 links,
 *    falls back to Headless Chromium reading public links (stops immediately on CAPTCHA / login wall).
 */
export async function discoverVideosForAccount(
  account: Account,
  options?: { fetchImpl?: typeof fetch; allowBrowserFallback?: boolean }
): Promise<DiscoveredVideo[]> {
  if (!account.auto_discover || !account.enabled) return [];
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowBrowserFallback = options?.allowBrowserFallback ?? true;

  try {
    if (account.platform === 'youtube') {
      const channelId = await resolveYouTubeChannelId(account.profile_url, fetchImpl);
      if (!channelId) return [];
      const rssRes = await fetchImpl(
        `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`
      );
      if (!rssRes.ok) return [];
      const xml = await rssRes.text();
      return parseYouTubeRssXml(xml, 10);
    }

    const res = await fetchImpl(account.profile_url, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'accept-language': 'en-US,en;q=0.9',
      },
    });

    if (res.ok) {
      const html = await res.text();
      const httpLinks = extractPublicVideoLinks(account.platform, html, 10, account.profile_url);
      if (httpLinks.length > 0) return httpLinks;
    }

    if (allowBrowserFallback) {
      return await discoverPublicVideosWithBrowser(account);
    }

    return [];
  } catch {
    return [];
  }
}

async function discoverPublicVideosWithBrowser(account: Account): Promise<DiscoveredVideo[]> {
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    await page.goto(account.profile_url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await page.waitForTimeout(3000);

    const bodyText = (await page.locator('body').innerText().catch(() => '')).slice(0, 3000);
    if (/captcha|verify you are human|drag the slider|log in to continue/i.test(bodyText)) {
      return [];
    }

    const hrefs = await page
      .locator('a[href]')
      .evaluateAll((els) => els.map((el) => (el as HTMLAnchorElement).href))
      .catch(() => [] as string[]);

    const combined = hrefs.join('\n') + '\n' + (await page.content());
    return extractPublicVideoLinks(account.platform, combined, 10, account.profile_url);
  } catch {
    return [];
  } finally {
    if (browser) await browser.close();
  }
}

async function resolveYouTubeChannelId(
  profileUrl: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const directMatch = profileUrl.match(/\/channel\/(UC[\w-]{22})/);
  if (directMatch?.[1]) return directMatch[1];

  const res = await fetchImpl(profileUrl, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; SocialFlowMonitor/1.0)' },
  });
  if (!res.ok) return null;
  const html = await res.text();
  const metaMatch = html.match(/"channelId":"(UC[\w-]{22})"/);
  return metaMatch?.[1] ?? null;
}
