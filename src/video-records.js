// Isolated world. Only retain a small window of media metadata for this tab.
// Page events are untrusted. They can supply candidates, never trigger a save.
const CutVideos = (() => {
  "use strict";
  const { getPlatformFromPageUrl, getPostIdFromPageUrl, normalizeVideoUrl } = XPhotoSaverUrlUtils;
  const platform = getPlatformFromPageUrl(location.href);
  const byPost = new Map();
  const byMedia = new Map();
  let onChange;
  function remember(map, key, value) {
    if (!key) return;
    map.delete(key);
    map.set(key, value);
    if (map.size > 300) map.delete(map.keys().next().value);
  }

  function posterId(input) {
    try {
      const url = new URL(input);
      if (url.hostname === "pbs.twimg.com") {
        return url.pathname.match(/^\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/([\w-]+)/)?.[1];
      }
    } catch { /* a player need not have a poster */ }
    return "";
  }

  function receive(event) {
    if (typeof event.detail !== "string" || event.detail.length > 4_000_000) return;
    let posts;
    try { posts = JSON.parse(event.detail); } catch { return; }
    if (!Array.isArray(posts)) return;
    const meta = [];
    for (const post of posts) {
      try {
        if (platform !== "x") {
          const record = CutMetaVideo.readPost(post);
          if (record) meta.push(record);
          continue;
        }
        if (getPlatformFromPageUrl(post?.pageUrl) !== platform || !post.pageUrl.startsWith("https://") ||
            !Array.isArray(post.photos) || !post.photos.length || post.photos.length > 50) continue;
        const id = getPostIdFromPageUrl(post.pageUrl);
        if (!id) continue;
        const videos = post.photos.map(({srcUrl, poster, index}) => {
          const { mediaId } = normalizeVideoUrl(srcUrl, post.pageUrl);
          if (!Number.isSafeInteger(index) || index < 1 || index > 50) throw new Error();
          return { kind: "video", srcUrl, poster, index, mediaId, pageUrl: post.pageUrl };
        });
        for (const item of videos) {
          remember(byMedia, item.mediaId, item);
          remember(byMedia, posterId(item.poster), item);
        }
        remember(byPost, id, videos);
      } catch { /* ignore invalid or incomplete page data */ }
    }
    if (meta.length) CutMetaPhotos.addRecords(meta);
    onChange?.();
  }
  if (platform !== "bsky") document.addEventListener("cut-post-videos", receive);

  // A player loaded without post metadata may expose its master playlist as
  // a resource. Only match the exact poster ID, never the last playing video.
  if (platform === "x" && typeof PerformanceObserver === "function") {
    const observer = new PerformanceObserver((list) => {
      let changed = false;
      for (const { name } of list.getEntries()) {
        if (!/^https:\/\/video\.twimg\.com\/(?:ext_tw_video|amplify_video)\/\d+\/(?:pu\/)?pl\/[\w-]+\.m3u8(?:\?|$)/.test(name)) continue;
        const { mediaId } = normalizeVideoUrl(name, location.href);
        if (!byMedia.has(mediaId)) {
          remember(byMedia, mediaId, { kind: "video", mediaId, srcUrl: name });
          changed = true;
        }
      }
      if (changed) onChange?.();
    });
    observer.observe({ type: "resource", buffered: true });
  }
  return {
    getPostVideos: (postId) => byPost.get(String(postId)) || [],
    getVideoByPoster: (poster) => byMedia.get(posterId(poster)),
    onUpdate(callback) { onChange = callback; }
  };
})();
