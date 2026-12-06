import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { extractPageMetadata, extractServerMetadata } from '../src/core/lateron/metadata';
import { canonicalKey, douyinVideoId, youtubeThumbnailUrls, youtubeVideoId } from '../src/core/lateron/url';

const PAGE_URL = 'https://example.test/articles/story';
const VIDEO_ID = 'dQw4w9WgXcQ';
const OLD_VIDEO_ID = 'mrf4byBrtXc';
const DOUYIN_ID = '7123456789012345678';
const OLD_DOUYIN_ID = '7123456789012345890';

function page(head = '', body = ''): Document {
  return parseHTML('<html><head>' + head + '</head><body>' + body + '</body></html>').document;
}

function imageSize(node: Element | null, width: number, height: number, loaded = false): void {
  if (!node) throw new Error('Missing image fixture');
  Object.defineProperties(node, {
    clientWidth: { value: width },
    clientHeight: { value: height },
    naturalWidth: { value: loaded ? width : 0 },
    naturalHeight: { value: loaded ? height : 0 },
  });
}

describe('canonical URL matching', () => {
  it('matches supported video URL variants while preserving case-sensitive IDs', () => {
    const variants = [
      'https://www.youtube.com/watch?v=' + VIDEO_ID + '&list=watch-later&t=45',
      'https://www.youtube.com/shorts/' + VIDEO_ID,
      'https://www.youtube-nocookie.com/embed/' + VIDEO_ID,
      'https://www.youtube.com/live/' + VIDEO_ID,
      'https://youtu.be/' + VIDEO_ID + '?si=tracking',
      'https://m.youtube.com/watch?v=' + VIDEO_ID,
      'https://music.youtube.com/watch?v=' + VIDEO_ID,
    ];
    for (const variant of variants) {
      expect(youtubeVideoId(variant)).toBe(VIDEO_ID);
      expect(canonicalKey(variant)).toBe('https://youtube.com/watch?v=' + VIDEO_ID);
    }
    expect(youtubeThumbnailUrls('https://www.youtube.com/watch?v=' + VIDEO_ID)).toEqual(
      ['maxresdefault', 'hq720', 'hqdefault', 'mqdefault']
        .map((name) => 'https://i.ytimg.com/vi/' + VIDEO_ID + '/' + name + '.jpg'),
    );
  });

  it('removes tracking while retaining content parameters and SPA routes', () => {
    expect(canonicalKey('https://WWW.Example.test/post/?utm_term=x&b=2&SPM=s&a=1&reference=record#section'))
      .toBe('https://example.test/post?a=1&b=2&reference=record');
    expect(canonicalKey('http://www.example.test:8080/#/articles/def'))
      .toBe('http://example.test:8080/#/articles/def');
    expect(canonicalKey('https://example.test/post?a=b&a=a')).toBe('https://example.test/post?a=b&a=a');
    expect(canonicalKey('chrome://extensions')).toBeUndefined();
    expect(canonicalKey('https://person:password@example.test/')).toBeUndefined();
    expect(youtubeVideoId('https://youtube.com.example.test/watch?v=' + VIDEO_ID)).toBeUndefined();
    expect(youtubeVideoId('https://youtube.com:8080/watch?v=' + VIDEO_ID)).toBeUndefined();
    expect(youtubeVideoId('https://youtube.com/watch?v=tooShort')).toBeUndefined();
  });

  it('only recognizes video IDs on a genuine Douyin domain', () => {
    expect(douyinVideoId('https://www.douyin.com/video/' + DOUYIN_ID)).toBe(DOUYIN_ID);
    expect(douyinVideoId('https://v.iesdouyin.com/note/' + DOUYIN_ID)).toBe(DOUYIN_ID);
    expect(douyinVideoId('https://www.douyin.com/?modal_id=' + DOUYIN_ID)).toBe(DOUYIN_ID);
    expect(douyinVideoId('https://unrelated.test/video/' + DOUYIN_ID)).toBeUndefined();
  });
});

describe('content metadata', () => {
  it('chooses a live body headline and valid share image using the document base', () => {
    const document = page(
      '<base href="/assets/"><title>Old home title</title>'
      + '<meta property="og:site_name" content="小红书">'
      + '<meta property="og:title" content="Old share title">'
      + '<meta property="og:image" content="/fe-platform/cover.jpg">'
      + '<meta name="twitter:image" content="cards/story.jpg">'
      + '<link rel="shortcut icon" href="favicon.svg">',
      '<header><h1>Navigation</h1></header><article><header><h1>窗边的第一缕阳光 - 小红书</h1></header>'
      + '<p>This brief sets out the technical stages of the article in enough detail to count as a summary.</p></article>',
    );
    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      title: '窗边的第一缕阳光',
      titleSource: 'dom-headline',
      coverUrl: 'https://example.test/assets/cards/story.jpg',
      coverSource: 'share',
      siteName: '小红书',
      faviconUrl: 'https://example.test/assets/favicon.svg',
      summary: 'This brief sets out the technical stages of the article in enough detail to count as a summary.',
    });
  });

  it('keeps a higher-resolution site icon separate from the page cover', () => {
    const document = page('<link rel="icon" sizes="16x16" href="/small.png">'
      + '<link rel="apple-touch-icon" sizes="180x180" href="/touch.png">'
      + '<link rel="icon" sizes="48x48" href="/medium.png">');

    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      faviconUrl: 'https://example.test/touch.png', coverUrl: '',
    });
  });

  it.each([
    ['image_src', '<link rel="image_src" href="/old-cover.jpg">'],
    ['itemprop', '<meta itemprop="image" content="/old-cover.jpg">'],
    ['jsonld', '<script type="application/ld+json">{"image":[null,{"contentUrl":"/old-cover.jpg"}]}</script>'],
  ])('extracts %s covers before video posters', (source, markup) => {
    const document = page(markup, '<video poster="/poster.jpg"></video>');
    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      coverUrl: 'https://example.test/old-cover.jpg', coverSource: source,
    });
  });

  it('strips declared hyphenated site names while preserving ordinary title suffixes', () => {
    const head = '<meta property="og:site_name" content="Example-Site">';
    const document = page(head, '<article><h1>Building a shed — Field notes - Example-Site</h1></article>');
    expect(extractPageMetadata(document, PAGE_URL).title).toBe('Building a shed — Field notes');
  });

  it('falls through poster, background, lazy load and bounded image layers', () => {
    const document = page(
      '<meta property="og:image" content="data:image/png;base64,abc">',
      '<video poster="/poster.jpg"></video>'
      + '<div style="background-image:url(/lead.jpg)"></div>'
      + '<img id="lazy" data-src="/lazy.jpg" src="blob:https://example.test/mock">'
      + '<img id="generic" src="/placeholder.jpg"><img id="loaded" src="/loaded.jpg">',
    );
    imageSize(document.querySelector('div'), 400, 300);
    imageSize(document.getElementById('lazy'), 400, 300);
    imageSize(document.getElementById('generic'), 2000, 1200, true);
    imageSize(document.getElementById('loaded'), 400, 300, true);
    expect(extractPageMetadata(document, PAGE_URL).coverSource).toBe('poster');
    document.querySelector('video')?.remove();
    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      coverUrl: 'https://example.test/lead.jpg', coverSource: 'background',
    });
    document.querySelector('div')?.remove();
    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      coverUrl: 'https://example.test/lazy.jpg', coverSource: 'lazy',
    });
    document.getElementById('lazy')?.remove();
    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      coverUrl: 'https://example.test/loaded.jpg', coverSource: 'biggest',
    });
  });

  it('uses a usable share image when the first Open Graph entry is generic', () => {
    const head = '<meta property="og:image" content="/site-logo.jpg">'
      + '<meta property="og:image" content="/article-cover.avif">'
      + '<meta property="og:image" content="/secondary.jpg">';
    expect(extractPageMetadata(page(head), PAGE_URL)).toMatchObject({
      coverUrl: 'https://example.test/article-cover.avif', coverSource: 'share',
    });
    expect(extractServerMetadata('<head>' + head + '</head>', PAGE_URL)).toMatchObject({
      coverUrl: 'https://example.test/article-cover.avif', coverSource: 'server',
    });
  });

  it('finds responsive, lazy and picture covers before Chrome resolves currentSrc', () => {
    const variants = [
      [
        '<img width="800" height="450" srcset="/lead-480.jpg 480w, /lead-1200.jpg 1200w">',
        'https://example.test/lead-1200.jpg',
      ],
      [
        '<img width="800" height="450" data-srcset="data:image/png;base64,AA 1x, /lazy.jpg?crop=8,4 2x">',
        'https://example.test/lazy.jpg?crop=8,4',
      ],
      [
        '<picture><source srcset="/scene-480.avif 480w, /scene-1000.avif 1000w">'
          + '<img width="800" height="450" src="/placeholder.png"></picture>',
        'https://example.test/scene-1000.avif',
      ],
    ];
    for (const [body, coverUrl] of variants) {
      expect(extractPageMetadata(page('', body), PAGE_URL).coverUrl).toBe(coverUrl);
    }
  });

  it('does not let an inline currentSrc mask the declared remote image', () => {
    const document = page('', '<img src="/article-cover.jpg">');
    const image = document.querySelector('img');
    imageSize(image, 800, 450);
    Object.defineProperty(image, 'currentSrc', { value: 'data:image/png;base64,AA' });
    expect(extractPageMetadata(document, PAGE_URL).coverUrl).toBe('https://example.test/article-cover.jpg');
  });

  it('caps the biggest image and article paragraph scans', () => {
    const document = page('', '<img>'.repeat(80) + '<img id="extra" src="/extra.jpg">'
      + '<p>short</p>'.repeat(200) + '<p>' + 'Long but too late. '.repeat(10) + '</p>');
    imageSize(document.getElementById('extra'), 1200, 720, true);
    expect(extractPageMetadata(document, PAGE_URL)).toMatchObject({
      summary: '', coverUrl: '', coverSource: 'none',
    });
  });

  it('discards stale YouTube SPA metadata and uses verified embedded video data', () => {
    const document = page(
      '<title>Previous upload - YouTube</title>'
      + '<meta property="og:title" content="Previous upload">'
      + '<meta property="og:image" content="https://i.ytimg.com/vi/' + OLD_VIDEO_ID + '/hqdefault.jpg">'
      + '<script>var a = {"videoDetails":{"videoId":"' + OLD_VIDEO_ID + '","title":"Previous upload"}};'
      + 'var b = {"videoDetails":{"videoId":"' + VIDEO_ID + '","title":"Current upload",'
      + '"shortDescription":"Contains {braces} as text."}};</script>',
      '<ytd-watch-flexy video-id="' + OLD_VIDEO_ID + '"><ytd-watch-metadata><h1>Old DOM</h1></ytd-watch-metadata></ytd-watch-flexy>',
    );
    const url = 'https://www.youtube.com/watch?v=' + VIDEO_ID;
    expect(extractPageMetadata(document, url)).toMatchObject({
      title: 'Current upload',
      summary: 'Contains {braces} as text.',
      coverUrl: youtubeThumbnailUrls(url)[0],
      coverSource: 'youtube',
      videoId: VIDEO_ID,
    });
  });

  it('uses Douyin original cover and suppresses stale video clips', () => {
    const head = '<meta name="lark:url:video_title" content="Lark title - 抖音">'
      + '<meta name="lark:url:video_iframe_url" content="https://www.douyin.com/video/' + DOUYIN_ID + '">'
      + '<meta name="lark:url:video_cover_image_url" content="https://cdn.example.test/lark-cover.jpg">';
    const body = '<div data-e2e="detail-video-info" data-e2e-aweme-id="' + DOUYIN_ID + '"><h1>Live title</h1></div>'
      + '<div data-e2e="player-container"><img src="https://cdn.example.test/next-clip.jpg">'
      + '<img src="https://cdn.example.test/original-cover.jpg?sc=origin_cover"></div>';
    const url = 'https://www.douyin.com/video/' + DOUYIN_ID;
    expect(extractPageMetadata(page(head, body), url)).toMatchObject({
      title: 'Live title', coverSource: 'douyin', videoId: DOUYIN_ID, expectedVideoId: DOUYIN_ID,
      coverUrl: 'https://cdn.example.test/original-cover.jpg?sc=origin_cover',
    });
    expect(extractPageMetadata(page(head, body), 'https://www.douyin.com/video/' + OLD_DOUYIN_ID)).toMatchObject({
      title: '', coverUrl: '', videoId: DOUYIN_ID, expectedVideoId: OLD_DOUYIN_ID,
    });
  });
});

describe('server-side HTML fallback', () => {
  it('parses reordered attributes, entities and relative URLs without reading script text as metadata', () => {
    const html = '<html><head><!-- <meta property="og:title" content="Comment"> -->'
      + '<script>const data = \'<meta property="og:title" content="Script">\';</script>'
      + '<title>Generic list</title><base href="/assets/">'
      + '<meta CONTENT=\'Heat &amp; light &#x2600; and "quoted" directions\' PROPERTY=og:title>'
      + '<meta content="One > zero" name="description">'
      + '<meta property="og:image" content="/images/logo.svg">'
      + '<meta property="og:image:url" content="hero.jpg?width=720&amp;height=405">'
      + '<link rel="shortcut icon" href="/favicon.ico">'
      + '</head><body><meta property="og:site_name" content="Forged"></body></html>';
    expect(extractServerMetadata(html, PAGE_URL)).toMatchObject({
      title: 'Heat & light ☀ and "quoted" directions',
      titleSource: 'server',
      summary: 'One > zero',
      siteName: 'example.test',
      coverUrl: 'https://example.test/assets/hero.jpg?width=720&height=405',
      coverSource: 'server',
      faviconUrl: 'https://example.test/favicon.ico',
    });
  });

  it('uses JSON-LD if social tags are absent and rejects non-remote assets', () => {
    const html = '<head><meta property="og:image" content="blob:https://example.test/uuid">'
      + '<script type="application/ld+json">{"@graph":[{"headline":"A real story",'
      + '"description":"A short summary","image":{"contentUrl":"/lead.jpg"}}]}</script></head>';
    expect(extractServerMetadata(html, PAGE_URL)).toMatchObject({
      title: 'A real story', coverUrl: 'https://example.test/lead.jpg', summary: 'A short summary',
    });
  });
});
