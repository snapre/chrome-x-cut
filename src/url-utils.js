(function exposeUrlUtils(root) {
  "use strict";

  const TWITTER_MEDIA_HOST = "pbs.twimg.com";
  const TWITTER_MEDIA_PATH_PREFIX = "/media/";
  const BSKY_MEDIA_HOST = "cdn.bsky.app";
  const BSKY_PHOTO_PATH = /^\/img\/feed_(?:thumbnail|fullsize)\/plain\/(did:(?:plc|web):[a-zA-Z0-9._:%-]+)\/([a-zA-Z0-9]+)(?:@(?:jpeg|jpg|png|webp|avif))?$/;
  const META_MEDIA_HOST_SUFFIXES = ["cdninstagram.com", "fbcdn.net"];
  const FALLBACK_EXTENSION = "jpg";
  const EXTENSIONS_BY_FORMAT = {
    jpg: "jpg",
    jpeg: "jpg",
    png: "png",
    webp: "webp",
    gif: "gif",
    avif: "avif"
  };

  function normalizeTwitterImageUrl(input) {
    if (!input) {
      throw new Error("No image URL was provided.");
    }

    const url = new URL(input);
    if (url.protocol !== "https:" || url.hostname !== TWITTER_MEDIA_HOST) {
      throw new Error("This is not an X media image URL.");
    }

    if (!url.pathname.startsWith(TWITTER_MEDIA_PATH_PREFIX)) {
      throw new Error("Only X photo media URLs are supported.");
    }

    const rawFormat = url.searchParams.get("format") || inferFormatFromPath(url.pathname);
    const format = normalizeFormat(rawFormat);
    url.searchParams.set("format", format);
    url.searchParams.set("name", "orig");

    return {
      url: url.toString(),
      mediaId: extractTwitterMediaId(url.pathname),
      extension: EXTENSIONS_BY_FORMAT[format] || FALLBACK_EXTENSION
    };
  }

  function parseBskyPhoto(url) {
    if (url.protocol !== "https:" || url.hostname !== BSKY_MEDIA_HOST || url.port || url.username || url.password) {
      return null;
    }
    return url.pathname.match(BSKY_PHOTO_PATH);
  }

  function normalizeMediaImageUrl(input, pageUrl) {
    if (!input) {
      throw new Error("No image URL was provided.");
    }

    const url = new URL(input);
    if (url.hostname === TWITTER_MEDIA_HOST) {
      return Object.assign({ platform: "x" }, normalizeTwitterImageUrl(input));
    }

    const bskyPhoto = parseBskyPhoto(url);
    if (bskyPhoto) {
      const [, did, cid] = bskyPhoto;
      // Without a format suffix the CDN negotiates the encoding using Accept.
      return {
        url: `https://${BSKY_MEDIA_HOST}/img/feed_fullsize/plain/${did}/${cid}@jpeg`,
        platform: "bsky",
        mediaId: cid,
        extension: "jpg"
      };
    }

    if (url.protocol !== "https:" || !isMetaMediaHost(url.hostname) || /\.(?:mp4|m3u8|m4[sv]|webm)$/i.test(url.pathname)) {
      throw new Error("This is not a supported social media image URL.");
    }

    const format = normalizeFormat(inferFormatFromPath(url.pathname));
    return {
      url: url.toString(),
      platform: getPlatformFromPageUrl(pageUrl) || "instagram",
      mediaId: extractMetaMediaId(url.pathname),
      extension: EXTENSIONS_BY_FORMAT[format] || FALLBACK_EXTENSION
    };
  }

  function normalizeVideoUrl(input, pageUrl, mediaId) {
    const url = new URL(input);
    const hls = /\.m3u8$/i.test(url.pathname);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        (!hls && !/\.mp4$/i.test(url.pathname))) throw new Error("不支持这个视频地址。");
    const source = getPlatformFromPageUrl(pageUrl);
    let platform;
    let id;
    if (url.hostname === "video.twimg.com") {
      const match = url.pathname.match(/^\/(?:ext_tw_video|amplify_video)\/(\d+)\//) ||
        url.pathname.match(/^\/tweet_video\/([\w-]+)\.mp4$/);
      if (!match) throw new Error("无法识别 X 视频。");
      platform = "x";
      id = match[1];
    } else if (url.hostname === "video.bsky.app") {
      const match = decodeURIComponent(url.pathname).match(/^\/watch\/did:(?:plc|web):[\w.:%-]+\/([a-zA-Z0-9]+)\/playlist\.m3u8$/);
      if (!match) throw new Error("无法识别 Bluesky 视频。");
      platform = "bsky";
      id = match[1];
    } else if (isMetaMediaHost(url.hostname) && !hls) {
      platform = source === "threads" ? "threads" : "instagram";
      id = /^[\w-]{1,100}$/.test(String(mediaId || "")) ? String(mediaId) : extractMetaMediaId(url.pathname);
      // Byte ranges from the player are not a complete file.
      for (const param of ["bytestart", "byteend"]) {
        if (url.searchParams.has(param)) {
          url.search = url.search.slice(1).split("&").filter((part) => !part.startsWith(param + "=")).join("&");
        }
      }
    } else {
      throw new Error("视频来源不受支持。");
    }
    if (source && source !== platform) throw new Error("视频和帖子来源不匹配。");
    const keyPlatform = ["instagram", "threads"].includes(platform) ? "meta" : platform;
    return { url: url.href, platform, mediaId: id, extension: "mp4", hls, mediaKey: "video:" + keyPlatform + ":" + id };
  }

  function getMediaKey(input, mediaId) {
    try {
      const url = new URL(input);
      if (url.protocol !== "https:") return "";
      if (/\.(?:mp4|m3u8)$/i.test(url.pathname)) return normalizeVideoUrl(input, "", mediaId).mediaKey;

      const bskyPhoto = parseBskyPhoto(url);
      if (bskyPhoto) return `bsky:${bskyPhoto[2]}`;

      const filename = decodeURIComponent(url.pathname.split("/").pop()).replace(/\.[a-z0-9]+$/i, "");
      if (!filename) return "";

      if (url.hostname === TWITTER_MEDIA_HOST && url.pathname.startsWith(TWITTER_MEDIA_PATH_PREFIX)) {
        return `x:${filename}`;
      }
      if (isMetaMediaHost(url.hostname)) {
        // The same Meta asset can be served from different CDN hosts and rendition paths.
        return `meta:${filename}`;
      }
    } catch (_error) {
      // Older records without a usable thumbnail cannot identify the original image.
    }
    return "";
  }

  function makeImageFilename(parts) {
    const statusId = sanitizeFilenamePart(parts.statusId || "unknown-status");
    const mediaId = sanitizeFilenamePart(parts.mediaId || "image");
    const extension = sanitizeFilenamePart(parts.extension || FALLBACK_EXTENSION).toLowerCase();
    const platform = sanitizePlatform(parts.platform || "x");
    return `${platform}-${statusId}-${mediaId}.${extension}`;
  }

  function getMediaImageQualityScore(input) {
    try {
      const url = new URL(input);
      if (!isMetaMediaHost(url.hostname)) {
        return 0;
      }

      const transform = url.searchParams.get("stp") || "";
      const size = transform.match(/(?:^|_)[sp](\d+)x(\d+)(?:_|$)/i);
      if (!size) {
        return 1_000_000_000;
      }

      return Number(size[1]) * Number(size[2]);
    } catch (_error) {
      return 0;
    }
  }

  function sortMediaImageUrlsByQuality(urls) {
    return Array.from(urls || []).sort((left, right) => {
      return getMediaImageQualityScore(right) - getMediaImageQualityScore(left);
    });
  }

  function getStatusIdFromPageUrl(pageUrl) {
    return getPostIdFromPageUrl(pageUrl);
  }

  function getPostIdFromPageUrl(pageUrl) {
    if (!pageUrl) {
      return "";
    }

    try {
      const url = new URL(pageUrl);
      const patterns = [
        /\/status(?:es)?\/(\d+)/,
        /\/post\/([a-zA-Z0-9_-]+)/,
        /\/(?:p|reel|reels|tv)\/([a-zA-Z0-9_-]+)/
      ];
      for (const pattern of patterns) {
        const match = url.pathname.match(pattern);
        if (match) {
          return match[1];
        }
      }
      return "";
    } catch (_error) {
      return "";
    }
  }

  function getPlatformFromPageUrl(pageUrl) {
    if (!pageUrl) {
      return "";
    }

    try {
      const hostname = new URL(pageUrl).hostname.toLowerCase();
      if (hostname === "bsky.app") return "bsky";
      if (hostname === "x.com" || hostname.endsWith(".x.com") || hostname === "twitter.com" || hostname.endsWith(".twitter.com")) {
        return "x";
      }
      if (hostname === "threads.com" || hostname.endsWith(".threads.com") || hostname === "threads.net" || hostname.endsWith(".threads.net")) {
        return "threads";
      }
      if (hostname === "instagram.com" || hostname.endsWith(".instagram.com")) {
        return "instagram";
      }
    } catch (_error) {
      return "";
    }
    return "";
  }

  function sanitizeFilenamePart(value) {
    return String(value)
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "")
      .slice(0, 120) || "image";
  }

  function inferFormatFromPath(pathname) {
    const extension = pathname.split(".").pop();
    if (!extension || extension.includes("/")) {
      return "";
    }
    return extension.toLowerCase();
  }

  function normalizeFormat(format) {
    const normalized = String(format || FALLBACK_EXTENSION).toLowerCase();
    return EXTENSIONS_BY_FORMAT[normalized] ? normalized : FALLBACK_EXTENSION;
  }

  function extractTwitterMediaId(pathname) {
    const raw = decodeURIComponent(pathname.slice(TWITTER_MEDIA_PATH_PREFIX.length));
    return sanitizeFilenamePart(raw.replace(/\.[a-zA-Z0-9]+$/, ""));
  }

  function extractMetaMediaId(pathname) {
    const filename = decodeURIComponent(pathname.split("/").filter(Boolean).pop() || "image");
    return sanitizeFilenamePart(filename.replace(/\.[a-zA-Z0-9]+$/, ""));
  }

  function isMetaMediaHost(hostname) {
    const normalized = String(hostname || "").toLowerCase();
    return META_MEDIA_HOST_SUFFIXES.some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
  }

  function sanitizePlatform(platform) {
    const normalized = String(platform || "").toLowerCase();
    return ["x", "threads", "instagram", "bsky"].includes(normalized) ? normalized : "social";
  }

  function formatBytes(value) {
    if (!Number.isSafeInteger(value) || value < 0) return "";
    if (value < 1024) return `${value} B`;
    const power = Math.min(3, Math.floor(Math.log2(value) / 10));
    return `${(value / 1024 ** power).toFixed(1)} ${["B", "KB", "MB", "GB"][power]}`;
  }

  const api = {
    formatBytes,
    getMediaKey,
    getPlatformFromPageUrl,
    getPostIdFromPageUrl,
    getStatusIdFromPageUrl,
    getMediaImageQualityScore,
    makeImageFilename,
    normalizeMediaImageUrl,
    normalizeVideoUrl,
    normalizeTwitterImageUrl,
    sanitizeFilenamePart,
    sortMediaImageUrlsByQuality
  };

  root.XPhotoSaverUrlUtils = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
