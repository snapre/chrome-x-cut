const CutXPhotos = (() => {
  "use strict";

  const LINK = 'a[href*="/photo/"]';
  const PHOTO_PATH = /^(\/[^/]+\/status(?:es)?\/(\d+))\/photo\/(\d+)\/?$/;
  const POST = 'article, [data-testid="tweet"]';
  const MEDIA = 'img, source, [style*="pbs.twimg.com/media/"]';
  const MENU = '[data-testid="caret"], [aria-label="More"], [aria-label="更多"]';
  const mediaKey = XPhotoSaverUrlUtils.getMediaKey;

  function mediaSource(node) {
    return node.currentSrc || node.src || node.style.backgroundImage.match(/https:\/\/pbs\.twimg\.com\/media\/[^"')\s]+/)?.[0];
  }

  function readPhoto(link) {
    // X often paints the same resource twice, as both an img and a background.
    for (const node of link.querySelectorAll('img, [style*="pbs.twimg.com/media/"]')) {
      const src = mediaSource(node);
      if (mediaKey(src).startsWith("x:")) return src;
    }
    return "";
  }

  function getGroup(element, src, extractMediaUrls) {
    const link = element.closest(LINK);
    const viewer = !link && element.closest('[role="dialog"], [data-testid="swipe-to-dismiss"]');
    const path = (link || (viewer && location))?.pathname?.match(PHOTO_PATH);
    if (!path) {
      const post = element.closest(POST);
      if (!post || !mediaKey(src).startsWith("x:")) return null;
      const group = getCardGroup(post, getPostUrl(post), extractMediaUrls);
      return group?.photos.some((photo) => mediaKey(photo.srcUrl) === mediaKey(src)) ? group : null;
    }

    // In the lightbox, match the open photo to its actual post behind the overlay.
    const source = link || Array.from(document.querySelectorAll(LINK)).find((item) =>
      item.pathname === path[0] && mediaKey(readPhoto(item)) === mediaKey(src));
    const post = source?.closest(POST);
    if (!post) return null;
    const slots = new Map();
    for (const item of post.querySelectorAll(LINK)) {
      const match = item.pathname.match(PHOTO_PATH);
      if (item.origin !== location.origin || match?.[2] !== path[2] || item.closest(POST) !== post) continue;
      const index = Number(match[3]);
      if (!slots.has(index) || !slots.get(index).srcUrl) {
        slots.set(index, { link: item, srcUrl: readPhoto(item), pageUrl: item.href });
      }
    }
    if (slots.size < 2) return null;

    const items = [...slots.keys()].sort((a, b) => a - b).map((index) => slots.get(index));
    return buildGroup(post, items, location.origin + path[1], viewer ? element : null);
  }

  function belongsToPost(node, post) {
    if (node.closest(POST) !== post) return false;
    const quote = node.parentElement.closest('[data-testid="quoteTweet"], div[role="link"]');
    return !quote || !post.contains(quote) || !quote.querySelector('[data-testid="User-Name"]');
  }

  function getPostUrl(post) {
    let current = "";
    for (const link of post.querySelectorAll('a[href*="/status/"], a[href*="/statuses/"]')) {
      const path = link.pathname.match(/^\/[^/]+\/status(?:es)?\/\d+\/?$/);
      if (!path || link.origin !== location.origin || !belongsToPost(link, post)) continue;
      if (link.querySelector("time")) return link.origin + path[0];
      if (link.pathname === location.pathname) current = link.origin + path[0];
    }
    return current;
  }

  // Shopping cards link to an advertiser, not to /status/.../photo/N.
  // Only take X's own images from this post. Never follow the outbound links.
  function getCardGroup(post, pageUrl, extractMediaUrls) {
    if (!pageUrl) return null;
    const items = [];
    const seen = new Set();
    for (const node of post.querySelectorAll(MEDIA)) {
      if (!belongsToPost(node, post) || node.closest(LINK) || node.closest('[data-testid="videoPlayer"]')) continue;
      const srcUrl = extractMediaUrls ?
        extractMediaUrls(node).find((url) => mediaKey(url).startsWith("x:")) : mediaSource(node);
      const key = mediaKey(srcUrl);
      if (!key.startsWith("x:") || seen.has(key)) continue;
      // The clickable link can be an overlay sibling of the actual photo.
      // Keep each photo as its own tile even when links share a destination.
      seen.add(key);
      items.push({ link: node, srcUrl, pageUrl });
    }
    return items.length > 1 ? buildGroup(post, items, pageUrl) : null;
  }

  function getPostGroups(extractMediaUrls) {
    const groups = [];
    const visited = new Set();
    for (const menu of document.querySelectorAll(MENU)) {
      const post = menu.closest(POST);
      if (!post || visited.has(post) || !belongsToPost(menu, post)) continue;
      visited.add(post);
      const pageUrl = getPostUrl(post);
      const source = Array.from(post.querySelectorAll(LINK)).find((item) => {
        const path = item.pathname.match(PHOTO_PATH);
        return path && item.origin === location.origin && belongsToPost(item, post) &&
          (!pageUrl || path[2] === XPhotoSaverUrlUtils.getPostIdFromPageUrl(pageUrl));
      });
      const group = source ? getGroup(source) : getCardGroup(post, pageUrl, extractMediaUrls);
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
    const photos = uniquePhotos(items);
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

  function uniquePhotos(items) {
    const photos = new Map();
    for (const { srcUrl, pageUrl } of items) {
      const key = mediaKey(srcUrl);
      if (key && !photos.has(key)) photos.set(key, { srcUrl, pageUrl });
    }
    return [...photos.values()];
  }

  async function collect({ items, scroller, photos, count }) {
    if (photos.length === count) return photos;
    // Some strips mount their links first and load the media only near the viewport.
    const start = scroller?.scrollLeft;
    try {
      for (const item of items) {
        if (item.srcUrl) continue;
        if (scroller) {
          const offset = item.link.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
          scroller.scrollBy({ left: offset, behavior: "instant" });
        }
        for (let i = 0; i < 20 && item.link.isConnected && item.link.href === item.pageUrl; i++) {
          item.srcUrl = readPhoto(item.link);
          if (item.srcUrl) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!item.srcUrl) throw new Error("图片尚未加载完整，请滑动图组后重试。");
      }
      return uniquePhotos(items);
    } finally {
      if (scroller) scroller.scrollTo({ left: start, behavior: "instant" });
    }
  }

  return { getGroup, getPostGroups, collect };
})();
