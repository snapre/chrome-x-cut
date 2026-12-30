const CutXPhotos = (() => {
  "use strict";

  const LINK = 'a[href*="/photo/"]';
  const PHOTO_PATH = /^(\/[^/]+\/status(?:es)?\/(\d+))\/photo\/(\d+)\/?$/;
  const VIDEO_PATH = /^(\/[^/]+\/status(?:es)?\/(\d+))\/video\/(\d+)\/?$/;
  const POST = 'article, [data-testid="tweet"]';
  const VIEWER = '[role="dialog"], [data-testid="swipe-to-dismiss"]';
  const MEDIA = 'img, source, [style*="pbs.twimg.com/media/"]';
  const PLAYER = '[data-testid="videoComponent"], [data-testid="videoPlayer"]';
  const THUMB = 'img[src*="_video_thumb/"], [style*="_video_thumb/"]';
  const VIDEO = `video, ${PLAYER}, ${THUMB}`;
  const MENU = '[data-testid="caret"], [aria-label="More"], [aria-label="更多"]';
  const { getMediaKey: mediaKey, getPostIdFromPageUrl: postId, normalizeVideoUrl } = XPhotoSaverUrlUtils;

  function mediaSource(node) {
    return node.currentSrc || node.src || node.style.backgroundImage.match(/https:\/\/pbs\.twimg\.com\/[^"')\s]+/)?.[0];
  }

  function readPhoto(link) {
    // X often paints the same resource twice, as both an img and a background.
    for (const node of link.querySelectorAll('img, [style*="pbs.twimg.com/media/"]')) {
      const src = mediaSource(node);
      if (mediaKey(src).startsWith("x:")) return src;
    }
    return "";
  }

  function belongsToPost(node, post) {
    if (node.closest(POST) !== post) return false;
    const quote = node.parentElement.closest('[data-testid="quoteTweet"], div[role="link"]');
    return !quote || !post.contains(quote) || !quote.querySelector('[data-testid="User-Name"]');
  }

  function getPostUrl(post) {
    let current = "";
    let mediaPage = "";
    for (const link of post.querySelectorAll('a[href*="/status/"], a[href*="/statuses/"]')) {
      if (link.origin !== location.origin) continue;
      const path = link.pathname.match(/^\/[^/]+\/status(?:es)?\/\d+\/?$/);
      if (path && belongsToPost(link, post)) {
        if (link.querySelector("time")) return link.origin + path[0];
        if (link.pathname === location.pathname) current = link.origin + path[0];
      } else if (!mediaPage) {
        // Attachments can mount before the timestamp. Ignore plain text links.
        const media = link.pathname.match(PHOTO_PATH) || link.pathname.match(VIDEO_PATH);
        if (media && link.querySelector(`[data-testid="tweetPhoto"], ${MEDIA}, ${VIDEO}`) && belongsToPost(link, post)) {
          mediaPage = link.origin + media[1];
        }
      }
    }
    return current || mediaPage;
  }

  function videoTile(element) {
    const anchor = element.closest('a[href*="/video/"]');
    if (anchor?.origin === location.origin && VIDEO_PATH.test(anchor.pathname)) return anchor;
    return element.closest('[data-testid="videoComponent"]') || element.closest(PLAYER) || element;
  }

  function videoTiles(post, id) {
    const tiles = new Set();
    for (const element of post.querySelectorAll(VIDEO)) {
      if (!belongsToPost(element, post)) continue;
      const tile = videoTile(element);
      if (tile.tagName === "A" && postId(tile.href) !== id) continue;
      tiles.add(tile);
    }
    return [...tiles];
  }

  // A player often exposes only a blob: URL. Never guess which feed video is
  // playing from the last network request. Match the poster, slot or post.
  function videoId(url) {
    return typeof url === "string" && url.match(
      /^https:\/\/(?:pbs|video)\.twimg\.com\/(?:ext_tw|amplify|tweet)_video(?:_thumb)?\/([\w-]+)(?:[/.?]|$)/
    )?.[1];
  }

  function videoSources(tile) {
    const video = tile.tagName === "VIDEO" ? tile : tile.querySelector("video");
    const thumb = tile.matches(THUMB) ? tile : tile.querySelector(THUMB);
    const poster = video?.poster || (thumb && mediaSource(thumb));
    const direct = [video?.currentSrc, video?.src, video?.querySelector("source")?.src]
      .find((url) => /^https:\/\/video\.twimg\.com\/[^?#]+\.(?:mp4|m3u8)(?:\?|$)/i.test(url));
    return { poster, direct };
  }

  function readVideo(tile, { poster, direct }, pageUrl, records, position) {
    const identity = videoId(poster) || videoId(direct);
    const path = tile.pathname?.match(VIDEO_PATH) || (tile.closest(VIEWER) && location.pathname.match(VIDEO_PATH));
    const slot = path && path[2] === postId(pageUrl) ? Number(path[3]) : 0;
    const bySlot = slot && records.find((item) => item.index === slot);
    let record = identity && records.find((item) => videoId(item.srcUrl) === identity || videoId(item.poster) === identity);
    if (!record && poster) record = CutVideos.getVideoByPoster(poster);
    if (!record && !identity && !direct) {
      record = slot ? bySlot : records[position];
    }
    const srcUrl = record?.srcUrl || direct;
    if (!srcUrl || (identity && videoId(srcUrl) !== identity && videoId(record?.poster) !== identity)) return null;
    if (bySlot && mediaKey(bySlot.srcUrl) !== mediaKey(srcUrl)) return null;
    const source = pageUrl || record?.pageUrl || location.href;
    try {
      const info = normalizeVideoUrl(srcUrl, source, record?.mediaId);
      if (info.platform !== "x") return null;
      return { kind: "video", srcUrl: info.url, pageUrl: source, mediaId: info.mediaId, poster: poster || record?.poster };
    } catch {
      return null;
    }
  }

  function getVideo(element) {
    const tile = videoTile(element);
    const post = tile.closest(POST);
    const own = post && belongsToPost(tile, post);
    const path = tile.pathname?.match(VIDEO_PATH) || (!own && tile.closest(VIEWER) && location.pathname.match(VIDEO_PATH));
    const pageUrl = path ? location.origin + path[0] : own ? getPostUrl(post) : "";
    const records = pageUrl ? CutVideos.getPostVideos(postId(pageUrl)) : [];
    const sources = videoSources(tile);
    let position = -1;
    if (records.length && own && !path && !videoId(sources.poster) && !sources.direct) {
      const tiles = videoTiles(post, postId(pageUrl));
      if (tiles.length === records.length) position = tiles.indexOf(tile);
    }
    return readVideo(tile, sources, pageUrl, records, position);
  }

  function getGroup(element, src, extractMediaUrls) {
    const link = element.closest(LINK);
    const viewer = !link && element.closest(VIEWER);
    const path = (link || (viewer && location))?.pathname?.match(PHOTO_PATH);
    let post;
    let pageUrl;
    if (path) {
      // In the lightbox, match the open photo to its actual post behind the overlay.
      const source = link || Array.from(document.querySelectorAll(LINK)).find((item) =>
        item.pathname === path[0] && mediaKey(readPhoto(item)) === mediaKey(src));
      post = source?.closest(POST);
      pageUrl = location.origin + path[1];
    } else if (viewer && VIDEO_PATH.test(location.pathname)) {
      const [, page, id, index] = location.pathname.match(VIDEO_PATH);
      const active = CutVideos.getPostVideos(id).find((item) => item.index === Number(index));
      if (active && mediaKey(active.srcUrl) !== mediaKey(src)) return null;
      pageUrl = location.origin + page;
      post = Array.from(document.querySelectorAll(POST)).find((item) => postId(getPostUrl(item)) === postId(pageUrl));
    } else {
      post = element.closest(POST);
      pageUrl = post && getPostUrl(post);
    }
    if (!post || !pageUrl) return null;
    const quoted = path && postId(getPostUrl(post)) !== path[2];
    const group = postGroup(post, pageUrl, extractMediaUrls, viewer ? element : null, quoted);
    if (path) return group;
    return group?.photos.some((item) => mediaKey(item.srcUrl) === mediaKey(src)) ? group : null;
  }

  function postGroup(post, pageUrl, extractMediaUrls, viewer, quoted = false) {
    const id = postId(pageUrl);
    const slots = new Map();
    for (const item of post.querySelectorAll(LINK)) {
      const match = item.pathname.match(PHOTO_PATH);
      if (item.origin !== location.origin || match?.[2] !== id || item.closest(POST) !== post || item.querySelector(VIDEO)) continue;
      const index = Number(match[3]);
      if (!slots.has(index) || !slots.get(index).srcUrl) {
        slots.set(index, { link: item, srcUrl: readPhoto(item), pageUrl: item.href });
      }
    }
    const items = slots.size ? [...slots.keys()].sort((a, b) => a - b).map((index) => slots.get(index)) :
      cardPhotos(post, pageUrl, extractMediaUrls);
    const videos = CutVideos.getPostVideos(id).filter((item) => Number.isSafeInteger(item.index) && item.index > 0);
    // Never attach the enclosing article's players to a photo in a quoted post.
    const tiles = quoted ? [] : videoTiles(post, id);
    const indexed = new Map();
    const anonymous = [];
    for (const [i, tile] of tiles.entries()) {
      const sources = videoSources(tile);
      const video = readVideo(tile, sources, pageUrl, videos, videos.length === tiles.length ? i : -1);
      const item = video ? { link: tile, ...video } : { link: tile, kind: "video", pageUrl };
      const record = video && videos.find((entry) => videoId(entry.srcUrl) === video.mediaId);
      const index = record?.index || Number(tile.pathname?.match(VIDEO_PATH)?.[3]);
      if (index) {
        indexed.set(index, item);
      } else if (!video && videos.length > tiles.length && !sources.poster && !sources.direct) {
        // A virtual strip may mount only one posterless blob player. Its slot
        // is ambiguous for single saves, but the post still identifies every clip.
        anonymous.push(tile);
      } else {
        // For direct MP4 players with no slot metadata, preserve actual DOM order.
        const next = items.findIndex(({ link }) => tile.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING);
        items.splice(next < 0 ? items.length : next, 0, item);
      }
    }
    // Native strips can unmount off-screen players. Post metadata includes
    // their original positions among the photos, not just among the videos.
    if (items.length || tiles.length) {
      for (const record of videos) {
        if (indexed.has(record.index)) continue;
        const link = anonymous.shift() || tiles[0] || items[0].link;
        indexed.set(record.index, { ...record, kind: "video", link, pageUrl });
      }
    }
    for (const [index, item] of [...indexed].sort(([a], [b]) => a - b)) items.splice(index - 1, 0, item);
    return items.length > 1 ? buildGroup(post, items, pageUrl, viewer) : null;
  }

  // Shopping cards link to an advertiser, not to /status/.../photo/N.
  // Only take X's own images from this post. Never follow the outbound links.
  function cardPhotos(post, pageUrl, extractMediaUrls) {
    const items = [];
    const seen = new Set();
    for (const node of post.querySelectorAll(MEDIA)) {
      if (!belongsToPost(node, post) || node.closest(LINK) || node.closest(`video, ${PLAYER}`)) continue;
      const srcUrl = extractMediaUrls ?
        extractMediaUrls(node).find((url) => mediaKey(url).startsWith("x:")) : mediaSource(node);
      const key = mediaKey(srcUrl);
      if (!key.startsWith("x:") || seen.has(key)) continue;
      seen.add(key);
      items.push({ link: node, srcUrl, pageUrl });
    }
    return items;
  }

  function getPostGroups(extractMediaUrls) {
    const groups = [];
    const visited = new Set();
    for (const menu of document.querySelectorAll(MENU)) {
      const post = menu.closest(POST);
      if (!post || visited.has(post) || !belongsToPost(menu, post)) continue;
      visited.add(post);
      const pageUrl = getPostUrl(post);
      const group = pageUrl && postGroup(post, pageUrl, extractMediaUrls);
      if (!group) continue;
      // The menu button may sit in a vertical wrapper inside the header actions.
      let before = menu;
      while (before.parentElement !== post) {
        const style = getComputedStyle(before.parentElement);
        if (style.display.includes("flex") && style.flexDirection === "row" &&
            before.parentElement.children.length > 1) break;
        before = before.parentElement;
      }
      groups.push({ group, menu, before: before.parentElement === post ? menu : before });
    }
    return groups;
  }

  function buildGroup(post, items, pageUrl, viewer) {
    const photos = uniqueMedia(items);
    const count = photos.length + items.filter((item) => !item.srcUrl).length;
    if (count < 2) return null;

    // A horizontal strip can be much wider than its visible viewport.
    let root = items[0].link.parentElement;
    while (!items.every((item) => root.contains(item.link))) root = root.parentElement;
    let scroller;
    for (let node = root; node && node !== post; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== "visible") {
        scroller = node;
        break;
      }
    }
    return { root: viewer || scroller || root, pageUrl, count, photos, items, scroller };
  }

  function uniqueMedia(items) {
    const photos = new Map();
    for (const { srcUrl, pageUrl, kind, mediaId, poster } of items) {
      const key = mediaKey(srcUrl, mediaId);
      if (!key || photos.has(key)) continue;
      photos.set(key, kind === "video" ? { kind, srcUrl, pageUrl, mediaId, poster } : { srcUrl, pageUrl });
    }
    return [...photos.values()];
  }

  async function collect({ items, scroller, photos, count }) {
    if (photos.length === count) return photos;
    const start = scroller?.scrollLeft;
    try {
      for (const item of items) {
        if (item.srcUrl) continue;
        if (scroller) {
          const offset = item.link.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
          scroller.scrollBy({ left: offset, behavior: "instant" });
        }
        for (let i = 0; i < 20 && item.link.isConnected; i++) {
          if (item.kind === "video") {
            const video = getVideo(item.link);
            if (video && postId(video.pageUrl) === postId(item.pageUrl)) Object.assign(item, video);
          } else if (item.link.href === item.pageUrl) {
            item.srcUrl = readPhoto(item.link);
          } else break;
          if (item.srcUrl) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!item.srcUrl) throw new Error(item.kind === "video" ?
          "视频尚未加载完整，请播放后重试。" : "图片尚未加载完整，请滑动图组后重试。");
      }
      return uniqueMedia(items);
    } finally {
      if (scroller) scroller.scrollTo({ left: start, behavior: "instant" });
    }
  }

  return { getGroup, getPostGroups, getVideo, collect };
})();
