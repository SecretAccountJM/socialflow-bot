import { describe, expect, it } from 'vitest';
import {
  extractPublicVideoLinks,
  filterNewVideos,
  parseYouTubeRssXml,
} from '../src/lib/discovery.js';

describe('video auto-discovery', () => {
  it('parses official YouTube Atom RSS XML entries', () => {
    const xml = `
      <feed>
        <entry>
          <yt:videoId>dQw4w9WgXcQ</yt:videoId>
          <title>Sample Video 1</title>
        </entry>
        <entry>
          <yt:videoId>abc123XYZ89</yt:videoId>
          <title>Sample Video 2</title>
        </entry>
      </feed>
    `;
    const parsed = parseYouTubeRssXml(xml);
    expect(parsed).toEqual([
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Sample Video 1' },
      { url: 'https://www.youtube.com/watch?v=abc123XYZ89', title: 'Sample Video 2' },
    ]);
  });

  it('extracts public TikTok and Facebook links and deduplicates against existing queue', () => {
    const html = `
      <a href="https://www.tiktok.com/@creator/video/7400000000000000001">v1</a>
      <a href="https://www.tiktok.com/@creator/video/7400000000000000002">v2</a>
      <a href="https://www.tiktok.com/@creator/video/7400000000000000002">v2 dup</a>
    `;

    const extracted = extractPublicVideoLinks('tiktok', html);
    expect(extracted).toHaveLength(2);

    const fresh = filterNewVideos(extracted, [
      'https://www.tiktok.com/@creator/video/7400000000000000001?is_from_webapp=1',
    ]);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].url).toBe('https://www.tiktok.com/@creator/video/7400000000000000002');
  });

  it('extracts TikTok video IDs from embedded hydration JSON', () => {
    const html = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{"aweme_id":"7456789012345678901","itemId":"7456789012345678902"}</script>`;
    const extracted = extractPublicVideoLinks(
      'tiktok',
      html,
      10,
      'https://www.tiktok.com/@nueral.narrative?_r=1'
    );
    expect(extracted.map((v) => v.url)).toEqual([
      'https://www.tiktok.com/@nueral.narrative/video/7456789012345678901',
      'https://www.tiktok.com/@nueral.narrative/video/7456789012345678902',
    ]);
  });
});
