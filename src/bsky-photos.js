(function initBskyPhotos() {
  "use strict";

  const MEDIA = 'img[src*="cdn.bsky.app/img/feed_"], [style*="cdn.bsky.app/img/feed_"], ' +
    'video, img[src*="video.bsky.app/watch/"], [style*="video.bsky.app/watch/"]';
  const CARD = '[data-testid^="feedItem-"], [data-testid^="postThreadItem-"]';
  const POST = CARD + ', [role="link"], article';
  const AUTHOR = 'a[href^="/profile/"]:not([href*="/post/"])';
  const VIEWER = '[role="dialog"]';
  const { getMediaKey } = XPhotoSaverUrlUtils;

  function videoSource(element) {
    const poster = element.poster || (element.tagName === "IMG" && element.src) ||
      element.style?.backgroundImage?.match(/https:\/\/video\.bsky\.app\/watch\/[^"')\s]+/)?.[0];
    const srcUrl = [element.currentSrc, element.src, poster?.replace(/\/thumbnail\.jpg(?:\?.*)?$/, "/playlist.m3u8")]
      .find((url) => url?.startsWith("https://video.bsky.app/watch/") && getMediaKey(url).startsWith("video:bsky:"));
    if (srcUrl) return { kind: "video", srcUrl, poster };
  }

  function mediaOf(element) {
    const video = videoSource(element);
    if (video) return video;
    return { srcUrl: element.currentSrc || element.src ||
      element.style?.backgroundImage?.match(/https:\/\/cdn\.bsky\.app\/img\/feed_[^"')\s]+/)?.[0] };
  }

  function getVideo(element) {
    const video = videoSource(element);
    return video ? { ...video, pageUrl: getPageUrl(element, video.srcUrl) } : null;
  }

  function sourceElement(element, src) {
    if (!element.closest(VIEWER)) return element;

    // The lightbox only mounts the current image and leaves the feed URL unchanged.
    const key = getMediaKey(src);
    let source;
    for (const item of document.querySelectorAll(MEDIA)) {
      if (item.closest(VIEWER) || getMediaKey(mediaOf(item).srcUrl) !== key) continue;
      // A repost can show the same CID in different groups. Don't guess which one opened.
      if (source && source.closest(POST) !== item.closest(POST)) return null;
      source = item;
    }
    return source;
  }

  function getPageUrl(element, src) {
    const source = sourceElement(element, src);
    const post = source?.closest(POST);
    const link = source?.closest('a[href*="/post/"]') || post?.querySelector('a[href^="/profile/"][href*="/post/"]');
    const match = link?.pathname.match(/^\/profile\/[^/]+\/post\/[^/]+/);
    return match && link.origin === location.origin ? location.origin + match[0] : location.href;
  }

  // Quoted posts have their own link container. Link cards use the same CDN.
  function belongsTo(item, post) {
    return item.closest(POST) === post && !item.closest('a[href]:not([href*="/post/"])');
  }

  function getGroup(element, src) {
    const source = sourceElement(element, src);
    const post = source?.closest(POST);
    if (!post) return null;

    const pageUrl = getPageUrl(source, src);
    const photos = new Map();
    let root = source;
    for (const item of post.querySelectorAll(MEDIA)) {
      if (!belongsTo(item, post)) continue;
      const media = mediaOf(item);
      const key = getMediaKey(media.srcUrl);
      if (!key || photos.has(key)) continue;
      photos.set(key, { ...media, pageUrl });
      while (!root.contains(item)) root = root.parentElement;
    }
    if (photos.size < 2 || !photos.has(getMediaKey(src))) return null;
    return { root: source === element ? root : element, pageUrl, count: photos.size, photos: [...photos.values()] };
  }

  function getPostGroups() {
    const groups = [];
    for (const post of document.querySelectorAll(CARD)) {
      const images = post.querySelectorAll(MEDIA);
      if (images.length < 2) continue;
      const source = Array.from(images).find((img) => belongsTo(img, post));
      if (!source) continue;

      // Bluesky keeps its ellipsis in the footer. Use the author row above the
      // feed content, or the avatar/name row in an expanded thread.
      const content = source.closest('[data-testid="contentHider-post"]');
      const parent = content ? content.previousElementSibling :
        post.querySelector(`:scope > div > ${AUTHOR}`)?.parentElement;
      if (!parent?.querySelector(AUTHOR) || parent.closest(POST) !== post) continue;
      const group = getGroup(source, mediaOf(source).srcUrl);
      if (group) groups.push({ group, parent });
    }
    return groups;
  }

  globalThis.CutBskyPhotos = { getGroup, getVideo, getPageUrl, getPostGroups };
})();
