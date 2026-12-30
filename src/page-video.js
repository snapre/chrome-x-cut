// Page context only. Some players expose a blob URL while the post JSON has
// the playable files. Observe the site's own post loads, never issue a request.
(() => {
  "use strict";
  const isX = /(^|\.)(x|twitter)\.com$/.test(location.hostname);
  const site = location.hostname.replace(/^www\./, "");
  const limit = 24 * 1024 * 1024;

  function isPostRequest(input) {
    if (!input) return false;
    const { hostname, pathname } = new URL(input, location.href);
    if (isX) {
      return /^(?:api\.)?(?:x|twitter)\.com$/.test(hostname) &&
        /^\/(?:i\/api\/)?graphql\/[^/]+\/(?:Tweet|Home|User|List|Search|Bookmark|Likes|Community|Explore|Focal|Post|Profile|Media|Video|Following|ForYou)/i.test(pathname);
    }
    return (hostname === site || hostname.endsWith("." + site)) &&
      /^\/(?:api\/v1\/(?:feed|clips|media|discover|users)\/|(?:api\/)?graphql(?:\/|$))/.test(pathname);
  }

  function xPost(value) {
    const legacy = value.legacy || value;
    const items = legacy.extended_entities?.media;
    const id = legacy.id_str || value.rest_id;
    if (!Array.isArray(items) || !/^\d+$/.test(id)) return;
    const pageUrl = location.origin + "/i/status/" + id;
    const photos = [];
    for (const [i, item] of items.entries()) {
      const variants = item?.video_info?.variants;
      if (!Array.isArray(variants)) continue;
      const best = variants.filter((v) => /^https:\/\/video\.twimg\.com\/[^?#]+\.(?:mp4|m3u8)(?:\?|$)/i.test(v?.url))
        .sort((a, b) => Number(b.content_type === "video/mp4") - Number(a.content_type === "video/mp4") ||
          (b.bitrate || 0) - (a.bitrate || 0))[0];
      if (best) photos.push({
        kind: "video", pageUrl, srcUrl: best.url, poster: item.media_url_https,
        mediaId: item.id_str, index: i + 1
      });
    }
    if (photos.length) return { pageUrl, photos };
  }

  // Only send the media fields needed by the isolated parser. In particular,
  // never expose the whole GraphQL response or any request headers.
  function metaPost(post) {
    const code = post.code || post.shortcode;
    if (!code || post.carousel_parent_id || !/^[\w-]+$/.test(code)) return;
    const slides = post.carousel_media || post.edge_sidecar_to_children?.edges?.map((edge) => edge.node);
    const media = slides || [post];
    if (!Array.isArray(media) || media.length > 50 || !media.some((m) => m?.is_video || m?.media_type === 2)) return;
    const versions = (list) => Array.isArray(list) ? list.map(({ url, width, height, bitrate }) =>
      ({ url, width, height, bitrate })) : [];
    const fields = (m) => ({
      id: m.id, pk: m.pk, media_type: m.media_type, is_video: m.is_video,
      display_url: m.display_url, display_uri: m.display_uri, video_url: m.video_url,
      image_versions2: { candidates: versions(m.image_versions2?.candidates) },
      video_versions: versions(m.video_versions)
    });
    return { code, user: { username: post.user?.username }, product_type: post.product_type,
      ...(slides ? { carousel_media_count: post.carousel_media_count, carousel_media: slides.map(fields) } : fields(post)) };
  }

  function read(data) {
    const records = new Map();
    const walk = (value, depth) => {
      if (!value || typeof value !== "object" || depth > 50) return;
      let record;
      if (isX) {
        if (value.extended_entities || value.legacy?.extended_entities) record = xPost(value);
      } else if (value.media_type === 2 || value.is_video || value.carousel_media || value.edge_sidecar_to_children) {
        record = metaPost(value);
      }
      if (record) records.set(record.pageUrl || record.code, record);
      for (const child of Object.values(value)) walk(child, depth + 1);
    };
    if (typeof data === "string") {
      if (data.length > limit || !(isX ? /video_info/ : /video_versions|video_url|video_resources/).test(data)) return;
      // GraphQL may deliver newline-delimited patches.
      for (const line of data.split("\n")) {
        try { walk(JSON.parse(line.replace(/^for \(;;\);/, "")), 0); } catch { /* non-JSON response */ }
      }
    } else walk(data, 0);
    if (records.size) {
      document.dispatchEvent(new CustomEvent("cut-post-videos", { detail: JSON.stringify([...records.values()]) }));
    }
  }

  const fetch = window.fetch;
  window.fetch = function (...args) {
    const result = fetch.apply(this, args);
    result.then((response) => {
      if (response.ok && isPostRequest(response.url) && !(Number(response.headers.get("content-length")) > limit)) {
        return response.clone().text().then(read);
      }
    }).catch(() => {});
    return result;
  };

  function loaded() {
    try {
      if (this.status === 200 && isPostRequest(this.responseURL) && ["", "text", "json"].includes(this.responseType)) {
        read(this.response);
      }
    } catch { /* This observer must not affect the page's own request. */ }
  }
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", loaded, { once: true });
    return send.apply(this, args);
  };
})();
