(function initBskyPhotos() {
  "use strict";

  const MEDIA = 'img[src*="cdn.bsky.app/img/feed_"], [style*="cdn.bsky.app/img/feed_"]';
  const CARD = '[data-testid^="feedItem-"], [data-testid^="postThreadItem-"]';
  const POST = CARD + ', [role="link"], article';
  const AUTHOR = 'a[href^="/profile/"]:not([href*="/post/"])';
  const VIEWER = '[role="dialog"]';
  const { getMediaKey } = XPhotoSaverUrlUtils;

  function photoUrl(element) {
    return element.currentSrc || element.src ||
      element.style.backgroundImage.match(/https:\/\/cdn\.bsky\.app\/img\/feed_[^"')\s]+/)?.[0];
  }

  function sourceElement(element, src) {
    if (!element.closest(VIEWER)) return element;

    // The lightbox only mounts the current image and leaves the feed URL unchanged.
    const key = getMediaKey(src);
    let source;
    for (const item of document.querySelectorAll(MEDIA)) {
      if (item.closest(VIEWER) || getMediaKey(photoUrl(item)) !== key) continue;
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
      const srcUrl = photoUrl(item);
      const key = getMediaKey(srcUrl);
      if (!key || photos.has(key)) continue;
      photos.set(key, { srcUrl, pageUrl });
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
      const group = getGroup(source, photoUrl(source));
      if (group) groups.push({ group, parent });
    }
    return groups;
  }

  globalThis.CutBskyPhotos = { getGroup, getPageUrl, getPostGroups };
})();
