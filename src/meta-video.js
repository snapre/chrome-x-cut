// Read embedded and dynamically loaded posts using the same media rules.
(function initMetaVideo() {
  "use strict";

  const threads = /(^|\.)threads\.(net|com)$/.test(location.hostname);

  function isMediaUrl(input, video) {
    if (typeof input !== "string" || !input.startsWith("https://")) return false;
    try {
      const url = new URL(input);
      return !url.username && !url.password && !url.port &&
        /(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(url.hostname) &&
        (video ? /\.mp4$/i.test(url.pathname) : !/\.(?:mp4|m3u8|m4[sv]|webm)$/i.test(url.pathname));
    } catch {
      return false;
    }
  }

  function area(item, video) {
    const dimensions = item.url.match(/[=_][sp](\d+)x(\d+)/);
    return item.width * item.height || (dimensions ? dimensions[1] * dimensions[2] : video ? 0 : Number.MAX_SAFE_INTEGER);
  }

  function best(versions, video = false) {
    if (!Array.isArray(versions)) return undefined;
    return versions.filter((item) => isMediaUrl(item?.url, video))
      .sort((a, b) => area(b, video) - area(a, video) || (b.bitrate || 0) - (a.bitrate || 0))[0]?.url;
  }

  function readMedia(item) {
    if (!item) return null;
    const images = item.image_versions2?.candidates || [];
    const image = best(images) || best([{ url: item.display_url }, { url: item.display_uri }]);
    if (item.media_type === 2 || item.is_video) {
      const srcUrl = best(item.video_versions, true) || best([{ url: item.video_url }], true) || "";
      // A preview can arrive before the playable versions. Keep the marker
      // so that the poster is never silently saved as a photo.
      if (!srcUrl && !image) return null;
      const id = item.pk || item.id;
      const mediaId = typeof id === "string" && /^[\w-]{1,100}$/.test(id) ? id : undefined;
      return { kind: "video", srcUrl, poster: image, mediaId };
    }
    return image && (item.media_type === 1 || item.is_video === false) ? { srcUrl: image } : null;
  }

  function readPost(post) {
    const code = post.code || post.shortcode;
    if (!code || !/^[\w-]+$/.test(code) || post.carousel_parent_id) return null;
    const username = post.user?.username;
    if (threads && (!username || !/^[\w.]+$/.test(username))) return null;
    const edges = post.edge_sidecar_to_children?.edges;
    const slides = post.carousel_media || (Array.isArray(edges) && edges.map((edge) => edge?.node));
    if (!slides && !(post.media_type === 2 || post.is_video)) return null;
    if (slides && (!Array.isArray(slides) || !slides.length ||
        (post.carousel_media_count && post.carousel_media_count !== slides.length))) return null;
    const photos = (slides || [post]).map(readMedia);
    if (photos.includes(null)) return null;
    const route = !slides && (post.product_type === "clips" || /\/reels?\//.test(location.pathname)) ? "reel" : "p";
    const pageUrl = location.origin + (threads ? `/@${username}/post/${code}` : `/${route}/${code}/`);
    return { pageUrl, photos };
  }

  globalThis.CutMetaVideo = { readPost, isMediaUrl };
})();
