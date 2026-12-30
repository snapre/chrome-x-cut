(function initMetaPhotos() {
  "use strict";

  const { getPlatformFromPageUrl, getPostIdFromPageUrl, getMediaKey, sortMediaImageUrlsByQuality } = XPhotoSaverUrlUtils;
  const threads = getPlatformFromPageUrl(location.href) === "threads";
  const scriptCache = new WeakMap();
  const incomplete = "轮播图片未加载完整，请打开原帖后重试。";

  function bestSource(urls) {
    return sortMediaImageUrlsByQuality(urls.filter((url) => getMediaKey(url).startsWith("meta:")))[0];
  }

  function uniquePhotos(sources, pageUrl) {
    const photos = new Map();
    for (const srcUrl of sources) {
      const key = getMediaKey(srcUrl);
      if (key && !photos.has(key)) photos.set(key, { srcUrl, pageUrl });
    }
    return [...photos.values()];
  }

  // Both sites can supply the entire carousel in the page's JSON even when
  // only the active and adjacent slides are mounted. Match by photo, not URL
  // of the current page, which may be a feed, reply thread or quoted post.
  function readCarousels(script) {
    const groups = new Map();
    const text = script.textContent;
    if (!text.includes('"carousel_media"')) return groups;
    try {
      JSON.parse(text, (_key, post) => {
        if (!Array.isArray(post?.carousel_media) || !post.code || !/^[\w-]+$/.test(post.code)) return post;
        if ((post.carousel_media_count && post.carousel_media_count !== post.carousel_media.length) ||
            post.carousel_media.some((item) => ![1, 2].includes(item?.media_type))) return post;
        const username = post.user?.username;
        if (threads && (!username || !/^[\w.]+$/.test(username))) return post;
        const pageUrl = location.origin + (threads ? `/@${username}/post/${post.code}` : `/p/${post.code}/`);
        const sources = post.carousel_media.filter((item) => item.media_type === 1)
          .map((item) => bestSource((item.image_versions2?.candidates || []).map((image) => image.url)));
        if (!sources.includes(undefined)) {
          const photos = uniquePhotos(sources, pageUrl);
          for (const photo of photos) {
            const key = getMediaKey(photo.srcUrl);
            groups.set(key, groups.has(key) && groups.get(key)?.pageUrl !== pageUrl ? null : { pageUrl, photos });
          }
        }
        return post;
      });
    } catch {
      // Ignore unrelated or unfinished JSON blocks. The visible strip still works.
    }
    return groups;
  }

  function embeddedGroup(key) {
    let match = null;
    for (const script of document.querySelectorAll('script[type="application/json"]')) {
      if (!scriptCache.has(script)) scriptCache.set(script, readCarousels(script));
      const groups = scriptCache.get(script);
      if (!groups.has(key)) continue;
      const group = groups.get(key);
      if (!group || (match && match.pageUrl !== group.pageUrl)) return null;
      match = group;
    }
    return match;
  }

  function threadsStrip(element) {
    for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.matches('article, [role="region"]')) break;
      if (node.childElementCount > 1 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX) &&
          node.querySelectorAll("picture").length > 1 && !node.querySelector("time, article")) return node;
    }
    return null;
  }

  function stripPageUrl(root) {
    for (let node = root; node && node !== document.body; node = node.parentElement) {
      const link = node.querySelector(threads ? 'a[href*="/post/"]' : 'a[href*="/p/"]');
      const path = link?.pathname.match(threads ? /^\/@[\w.]+\/post\/[\w-]+/ : /^\/(?:[\w.]+\/)?p\/[\w-]+\/?/);
      if (path && link.origin === location.origin) return link.origin + path[0];
      if (node.matches('article, [role="region"], main')) break;
    }
    return location.origin + location.pathname;
  }

  function getGroup(element, src, extractMediaUrls) {
    const key = getMediaKey(src);
    if (!key.startsWith("meta:")) return null;
    const data = embeddedGroup(key);
    const linkedPost = getPostIdFromPageUrl(element.closest('a[href*="/p/"], a[href*="/post/"]')?.href);
    if (data && linkedPost && linkedPost !== getPostIdFromPageUrl(data.pageUrl)) return null;
    const list = !threads && element.closest("ul");
    const frame = list && list.closest('[role="presentation"]');
    const root = threads ? threadsStrip(element) : frame?.parentElement;
    if (data) {
      return data.photos.length > 1 ? { root: root || element, ...data, count: data.photos.length } : null;
    }
    if (!root || (list && list.querySelector('article, time, a[href*="/p/"]'))) return null;

    const pageUrl = stripPageUrl(root);
    const slides = threads ? [...root.children].filter((slide) => slide.querySelector("picture")) : [...list.children];
    const readSlide = (slide) => {
      if (slide.querySelector("video")) return null;
      const img = slide.querySelector(threads ? "picture img" : "img");
      return img ? bestSource(extractMediaUrls(img)) : undefined;
    };
    const sources = slides.map(readSlide);
    const photos = uniquePhotos(sources, pageUrl);
    if (!photos.some((item) => getMediaKey(item.srcUrl) === key)) return null;

    // Instagram uses a 1px list spacer positioned at the end of a virtual
    // strip. Only navigate inside this specific carousel, never between posts.
    if (list && list.firstElementChild?.style.width === "1px" && root.clientWidth) {
      const total = Math.round(list.scrollWidth / root.clientWidth);
      if (total < 2 || total > 50) return null;
      const mounted = sources.slice(1);
      if (mounted.length < total || mounted.includes(undefined)) {
        return { root, pageUrl, photos, count: null, list, total, readSlide };
      }
    } else if (sources.includes(undefined)) {
      return { root, pageUrl, photos, count: null, incomplete: true };
    }
    return photos.length > 1 ? { root, pageUrl, photos, count: photos.length } : null;
  }

  function postMenu(group) {
    const expected = getPostIdFromPageUrl(group.pageUrl);
    const links = threads ? 'a[href*="/post/"]' : 'a[href*="/p/"]';
    for (let node = group.root.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.matches('main, [role="region"]')) break;
      if (node.childElementCount > 1) {
        const icons = [...node.querySelectorAll("svg[aria-label], svg[title]")].filter((icon) =>
          /^(more( options)?|更多(选项|選項)?)$/i.test(icon.getAttribute("aria-label") || icon.getAttribute("title")));
        if (icons.length) {
          // A quoted post can have its own carousel without a menu. Never
          // attach it to the parent post's menu or a neighbouring reply.
          if (icons.length !== 1) return null;
          const ids = new Set([...node.querySelectorAll(links)].map((link) => getPostIdFromPageUrl(link.href)).filter(Boolean));
          if (ids.size > 1 || (ids.size && !ids.has(expected))) return null;
          if (!ids.size && !node.matches("article") && getPostIdFromPageUrl(location.href) !== expected) return null;
          return icons[0].closest('button, [role="button"]');
        }
      }
      if (node.matches("article")) break;
    }
    return null;
  }

  function getPostGroups(extractMediaUrls) {
    const results = [];
    const selector = threads ? 'div[style*="translateX("]' : '[role="presentation"] ul';
    for (const strip of document.querySelectorAll(selector)) {
      const images = strip.querySelectorAll(threads ? "picture img" : "li img");
      if (threads && images.length < 2) continue;
      for (const image of images) {
        const group = getGroup(image, bestSource(extractMediaUrls(image)), extractMediaUrls);
        if (!group) continue;
        const menu = postMenu(group);
        if (menu) {
          // The button sits inside a block or column inside the actions row.
          const before = menu.parentElement.childElementCount === 1 ? menu.parentElement : menu;
          results.push({ group, menu, before });
        }
        break;
      }
    }
    return results;
  }

  async function collect({ root, pageUrl, photos, list, total, readSlide, incomplete: missing }) {
    if (missing) throw new Error(incomplete);
    if (!list) return photos;
    const path = location.pathname;
    const slots = new Map();
    const index = (slide) => {
      const offset = slide?.style.transform.match(/translateX\(([\d.]+)px\)/)?.[1];
      return Math.round(Number(offset) / root.clientWidth);
    };
    const current = () => index(list.querySelector(":scope > li[tabindex]:not([inert])"));
    const start = current();
    let position = start;
    if (!Number.isInteger(start) || start >= total) throw new Error(incomplete);

    function readMounted() {
      for (const slide of list.querySelectorAll(":scope > li[tabindex]")) {
        const value = readSlide(slide);
        if (value !== undefined) slots.set(index(slide), value);
      }
    }

    async function move(direction) {
      const label = direction > 0 ? /^(next|下一步|下一张|下一張)$/i : /^(go back|previous|back|返回|上一步|上一张|上一張)$/i;
      // On the first and last slide the reverse button can mount just after
      // the track finishes moving, especially when only one step is needed.
      let button;
      for (let i = 0; i < 15; i++) {
        if (!list.isConnected || location.pathname !== path || current() !== position) throw new Error(incomplete);
        button = [...root.querySelectorAll(":scope > button[aria-label]")].find((item) => label.test(item.ariaLabel));
        if (button) break;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      if (!button) throw new Error(incomplete);
      button.click();
      for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (current() !== position + direction || !list.isConnected || location.pathname !== path) continue;
        const active = list.querySelector(":scope > li[tabindex]:not([inert])");
        if (Math.abs(active.getBoundingClientRect().left - root.getBoundingClientRect().left) < 2) {
          position += direction;
          return;
        }
      }
      throw new Error(incomplete);
    }

    try {
      readMounted();
      while (position > 0 && !slots.has(0)) {
        await move(-1);
        readMounted();
      }
      while (position < total - 1 && slots.size < total) {
        await move(1);
        readMounted();
      }
    } finally {
      while (position !== start) await move(Math.sign(start - position));
    }
    const sources = Array.from({ length: total }, (_, i) => slots.get(i));
    if (sources.includes(undefined)) throw new Error(incomplete);
    return uniquePhotos(sources, pageUrl);
  }

  globalThis.CutMetaPhotos = { getGroup, getPostGroups, collect };
})();
