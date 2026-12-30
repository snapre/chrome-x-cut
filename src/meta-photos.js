(function initMetaPhotos() {
  "use strict";

  const { getPlatformFromPageUrl, getPostIdFromPageUrl, getMediaKey, sortMediaImageUrlsByQuality } = XPhotoSaverUrlUtils;
  const threads = getPlatformFromPageUrl(location.href) === "threads";
  const { readPost, isMediaUrl } = CutMetaVideo;
  const scriptCache = new WeakMap();
  const captured = new Map();
  let capturedIndex = new Map();
  const incomplete = "轮播中的图片或视频未加载完整，请打开原帖后重试。";
  // Reel players also link to /reels/audio/... next to the post permalink.
  const postLinks = threads ? 'a[href*="/post/"]' :
    'a[href*="/p/"], a[href*="/reel/"]:not([href*="/audio/"]), a[href*="/reels/"]:not([href*="/audio/"])';

  function bestSource(urls) {
    return sortMediaImageUrlsByQuality(urls.filter((url) => isMediaUrl(url, false)))[0];
  }

  function uniquePhotos(sources, pageUrl) {
    const photos = new Map();
    for (const item of sources) {
      if (!item) continue;
      const key = getMediaKey(item.srcUrl, item.mediaId);
      if (key && !photos.has(key)) photos.set(key, { ...item, pageUrl });
    }
    return [...photos.values()];
  }

  // Match the media itself before the post URL. Feed pages can show many
  // independent posts, including quotes, replies and recycled carousel slots.
  function indexPost(index, { pageUrl, photos: slides }) {
    if (slides.some((item) => !item.srcUrl)) {
      for (const item of slides) {
        if (!item.srcUrl && item.poster) index.set("pending:" + getMediaKey(item.poster), { ...item, pageUrl });
      }
      return;
    }
    const photos = uniquePhotos(slides, pageUrl);
    const group = { pageUrl, photos, slides };
    const id = getPostIdFromPageUrl(pageUrl);
    index.set("post:" + id, group);
    for (const item of photos) {
      for (const url of [item.srcUrl, item.poster]) {
        if (!url) continue;
        const key = getMediaKey(url);
        if (!key) continue;
        const other = index.get(key);
        index.set(key, other === null || (other && other.pageUrl !== pageUrl) ? null : group);
      }
    }
  }

  // The page-world reader sends only media records. Treat its messages as
  // untrusted, and keep only a bounded number of recent posts for SPA feeds.
  function addRecords(records) {
    if (!Array.isArray(records)) return;
    for (const record of records) {
      if (typeof record?.pageUrl !== "string" || !Array.isArray(record.photos) || !record.photos.length || record.photos.length > 50) continue;
      const id = getPostIdFromPageUrl(record.pageUrl);
      if (!id || !record.pageUrl.startsWith(location.origin + "/")) continue;
      if (!record.photos.every((item) => isMediaUrl(item?.srcUrl, item?.kind === "video") ||
          (item?.kind === "video" && item.srcUrl === "" && isMediaUrl(item.poster, false)))) continue;
      const photos = record.photos.map(({ kind, srcUrl, poster, mediaId }) => kind === "video" ?
        { kind, srcUrl, poster: isMediaUrl(poster, false) ? poster : undefined,
          mediaId: typeof mediaId === "string" && /^[\w-]{1,100}$/.test(mediaId) ? mediaId : undefined } : { srcUrl });
      captured.delete(id);
      captured.set(id, { pageUrl: record.pageUrl, photos });
      if (captured.size > 150) captured.delete(captured.keys().next().value);
    }
    capturedIndex = new Map();
    for (const record of captured.values()) indexPost(capturedIndex, record);
  }

  function readEmbedded(script) {
    const groups = new Map();
    const text = script.textContent;
    if (!/"(?:carousel_media|edge_sidecar_to_children|video_versions|video_url)"/.test(text)) return groups;
    try {
      JSON.parse(text, (_key, post) => {
        if (post?.code || post?.shortcode) {
          const record = readPost(post);
          if (record) indexPost(groups, record);
        }
        return post;
      });
    } catch {
      // Ignore unrelated or unfinished JSON blocks. The visible strip still works.
    }
    return groups;
  }

  let indexes;
  function embeddedGroup(key) {
    if (!key) return null;
    if (!indexes) {
      indexes = Array.from(document.querySelectorAll('script[type="application/json"]'), (script) => {
        if (!scriptCache.has(script)) scriptCache.set(script, readEmbedded(script));
        return scriptCache.get(script);
      });
      // One scan per synchronous hover/header pass, rather than per image.
      Promise.resolve().then(() => { indexes = null; });
    }
    let match = null;
    for (const groups of [...indexes, capturedIndex]) {
      if (!groups.has(key)) continue;
      const group = groups.get(key);
      if (!group || (match && getPostIdFromPageUrl(match.pageUrl) !== getPostIdFromPageUrl(group.pageUrl))) return null;
      match = group;
    }
    return match;
  }

  function threadsStrip(element) {
    for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.matches('article, [role="region"]')) break;
      if (node.childElementCount > 1 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowX) &&
          node.querySelectorAll("picture, video").length > 1 && !node.querySelector("time, article")) return node;
    }
    return null;
  }

  function stripPageUrl(root) {
    for (let node = root; node && node !== document.body; node = node.parentElement) {
      const link = node.querySelector(postLinks);
      const path = link?.pathname.match(threads ? /^\/@[\w.]+\/post\/[\w-]+/ : /^\/(?:[\w.]+\/)?(?:p|reels?)\/[\w-]+\/?/);
      if (path && link.origin === location.origin) return link.origin + path[0];
      if (node.matches('article, [role="region"], main')) break;
    }
    return location.origin + location.pathname;
  }

  function videoAtSlide(element, group) {
    if (group.slides.length === 1) return group.photos[0];
    const slide = !threads && element.closest("li");
    if (slide) {
      const list = slide.parentElement;
      const frame = list.closest('[role="presentation"]');
      const offset = slide.style.transform.match(/translateX\(([\d.]+)px\)/)?.[1];
      const width = frame?.parentElement?.clientWidth;
      if (offset && width) return group.slides[Math.round(Number(offset) / width)];
      if (list.children.length === group.slides.length) return group.slides[[...list.children].indexOf(slide)];
    } else if (threads) {
      const strip = threadsStrip(element);
      const slides = strip && [...strip.children].filter((node) => node.querySelector("picture, video"));
      if (slides?.length === group.slides.length) return group.slides[slides.findIndex((node) => node.contains(element))];
    }
    return null;
  }

  function getVideo(element) {
    const player = element.tagName === "VIDEO" ? element : element.closest("video");
    const source = player || element;
    const direct = [source.currentSrc, source.src, player?.querySelector("source")?.src]
      .find((url) => isMediaUrl(url, true));
    const poster = player ? player.poster : (element.currentSrc || element.src);
    const key = direct && getMediaKey(direct);
    const posterKey = poster && getMediaKey(poster);
    const group = embeddedGroup(key) || embeddedGroup(posterKey);
    const linked = element.closest(postLinks);
    const linkedId = linked?.origin === location.origin && getPostIdFromPageUrl(linked.href);
    if (group && (!linkedId || getPostIdFromPageUrl(group.pageUrl) === linkedId)) {
      const video = group.photos.find((item) => item.kind === "video" &&
        ((key && getMediaKey(item.srcUrl) === key) || (posterKey && getMediaKey(item.poster) === posterKey)));
      if (video) return video;
    }
    if (!player) {
      const pending = posterKey && embeddedGroup("pending:" + posterKey);
      if (pending && (!linkedId || getPostIdFromPageUrl(pending.pageUrl) === linkedId)) return pending;
      if (!threads && linkedId && /\/reels?\//.test(linked.pathname)) {
        // Profile grids may expose just the reel cover until it is opened.
        const reel = embeddedGroup("post:" + linkedId);
        if (reel) return reel.photos.length === 1 && reel.photos[0].kind === "video" ? reel.photos[0] : null;
        return { kind: "video", srcUrl: "", pageUrl: linked.origin + linked.pathname };
      }
      return null;
    }

    // A blob: URL identifies a local player, never a downloadable resource.
    // Resolve it against the matching post and exact carousel position.
    const pageUrl = linkedId ? linked.href : stripPageUrl(player);
    const post = embeddedGroup("post:" + getPostIdFromPageUrl(pageUrl));
    const item = post && videoAtSlide(player, post);
    if (item?.kind === "video") return { ...item, pageUrl: post.pageUrl };
    if (direct) return { kind: "video", srcUrl: direct, pageUrl, poster: isMediaUrl(poster, false) ? poster : undefined };
    return null;
  }

  function getGroup(element, src, extractMediaUrls) {
    const key = getMediaKey(src);
    if (!key || !(isMediaUrl(src, false) || isMediaUrl(src, true))) return null;
    const data = embeddedGroup(key);
    const linkedPost = getPostIdFromPageUrl(element.closest(postLinks)?.href);
    if (data && linkedPost && linkedPost !== getPostIdFromPageUrl(data.pageUrl)) return null;
    const list = !threads && element.closest("ul");
    const frame = list && list.closest('[role="presentation"]');
    const root = threads ? threadsStrip(element) : frame?.parentElement;
    if (data) {
      const { pageUrl, photos } = data;
      return photos.length > 1 ? { root: root || element, pageUrl, photos, count: photos.length } : null;
    }
    if (!root || (list && list.querySelector('article, time, a[href*="/p/"]'))) return null;

    const pageUrl = stripPageUrl(root);
    const slides = threads ? [...root.children].filter((slide) => slide.querySelector("picture, video")) : [...list.children];
    const readSlide = (slide) => {
      const video = slide.querySelector("video");
      if (video) {
        const item = getVideo(video);
        return item?.srcUrl ? item : undefined;
      }
      const img = slide.querySelector(threads ? "picture img" : "img");
      const srcUrl = img && bestSource(extractMediaUrls(img));
      const item = img && getVideo(img);
      if (item) return item.srcUrl ? item : undefined;
      return srcUrl ? { srcUrl } : undefined;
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
    for (let node = group.root.parentElement; node && node !== document.body; node = node.parentElement) {
      if (node.matches('main, [role="region"]')) break;
      if (node.childElementCount > 1) {
        const icons = [...node.querySelectorAll("svg[aria-label], svg[title]")].filter((icon) =>
          /^(more( options)?|更多(选项|選項)?)$/i.test(icon.getAttribute("aria-label") || icon.getAttribute("title")));
        if (icons.length) {
          // A quoted post can have its own carousel without a menu. Never
          // attach it to the parent post's menu or a neighbouring reply.
          if (icons.length !== 1) return null;
          const ids = new Set([...node.querySelectorAll(postLinks)].map((link) => getPostIdFromPageUrl(link.href)).filter(Boolean));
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
      const images = strip.querySelectorAll(threads ? "picture img, video" : "li img, li video");
      if (threads && images.length < 2) continue;
      for (const image of images) {
        const src = image.tagName === "VIDEO" ? getVideo(image)?.srcUrl : bestSource(extractMediaUrls(image));
        const group = getGroup(image, src, extractMediaUrls);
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

  globalThis.CutMetaPhotos = { addRecords, getVideo, getGroup, getPostGroups, collect };
})();
