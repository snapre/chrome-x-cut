importScripts("url-utils.js", "gallery-store.js", "save-queue.js");

const HOST_NAME = "com.codex.x_photo_saver";
const MENU_ID = "save-social-original-photo";
const VIDEO_MENU_ID = "save-social-video";
const OPTIONS_SCHEMA_VERSION = 5;
const DEFAULT_OPTIONS = {
  mode: "photos",
  subdirectory: "X Images",
  albumId: "",
  albumName: "",
  keepFileAfterPhotosImport: false,
  optionsSchemaVersion: OPTIONS_SCHEMA_VERSION
};

chrome.runtime.onInstalled.addListener(() => {
  migrateOptions();
  chrome.contextMenus.removeAll(() => {
    const documentUrlPatterns = chrome.runtime.getManifest().content_scripts[0].matches;
    chrome.contextMenus.create({
      id: VIDEO_MENU_ID, title: "Save social video", contexts: ["video"], documentUrlPatterns
    });
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Save original social photo",
      contexts: ["image"],
      documentUrlPatterns,
      targetUrlPatterns: [
        "https://pbs.twimg.com/media/*",
        "https://cdn.bsky.app/img/feed_thumbnail/plain/*",
        "https://cdn.bsky.app/img/feed_fullsize/plain/*",
        "https://*.cdninstagram.com/*",
        "https://*.fbcdn.net/*"
      ]
    });
  });
});

chrome.runtime.onStartup.addListener(migrateOptions);
migrateOptions();

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (tab && [VIDEO_MENU_ID, MENU_ID].includes(info.menuItemId)) {
    // Resolve both blob players and their paused image overlays in the clicked frame.
    const handled = await chrome.tabs.sendMessage(tab.id, {
      type: "X_SAVE_CONTEXT_VIDEO", onlyIfVideo: info.menuItemId === MENU_ID
    }, { frameId: info.frameId ?? 0 }).catch(() => false);
    if (handled || info.menuItemId === VIDEO_MENU_ID) return;
  }
  if (info.menuItemId !== MENU_ID || !info.srcUrl) {
    return;
  }

  const origin = tab ? { tabId: tab.id, frameId: info.frameId, documentUrl: info.frameUrl || tab.url } : null;
  let pageUrl = info.pageUrl || tab?.url;
  if (tab && XPhotoSaverUrlUtils.getPlatformFromPageUrl(pageUrl) === "bsky") {
    const postUrl = await chrome.tabs.sendMessage(tab.id, {
      type: "X_GET_PHOTO_PAGE", srcUrl: info.srcUrl
    }, { frameId: info.frameId ?? 0 }).catch(() => "");
    pageUrl = postUrl || pageUrl;
  }
  enqueuePhoto(info.srcUrl, pageUrl, origin).then((result) => {
    notifyOrigin(origin, { type: "X_QUEUE_RESULT", srcUrl: info.srcUrl, result });
  }).catch((error) => {
    notifyOrigin(origin, { type: "X_QUEUE_RESULT", result: { ok: false, error: error.message } });
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  let request;
  switch (message?.type) {
    case "X_LIST_PHOTOS_ALBUMS":
      request = listPhotosAlbums();
      break;
    case "X_SAVE_PHOTO":
    case "X_SAVE_PHOTOS": {
      const origin = sender.tab ? {
        tabId: sender.tab.id,
        documentId: sender.documentId,
        frameId: sender.frameId,
        documentUrl: sender.url
      } : null;
      const options = { libraryOnly: message.libraryOnly === true };
      if (message.kind === "video") {
        options.video = { kind: "video", poster: message.poster, mediaId: message.mediaId, audioUrl: message.audioUrl };
      }
      request = message.type === "X_SAVE_PHOTOS" ?
        enqueuePhotos(message.photos, origin, options) :
        enqueuePhoto(message.srcUrl, message.pageUrl || sender.url, origin, options);
      break;
    }
    case "X_RETRY_PHOTO":
    case "X_RETRY_FAILED_PHOTOS":
    case "X_CANCEL_SAVE":
    case "X_LOOKUP_PHOTO_SIZE":
      if (sender.url !== chrome.runtime.getURL("src/popup.html")) {
        return undefined;
      }
      if (message.type === "X_CANCEL_SAVE") request = cancelPhoto(message.jobId);
      else if (message.type === "X_LOOKUP_PHOTO_SIZE") request = lookupPhotoSize(message.jobId);
      else if (message.type === "X_RETRY_FAILED_PHOTOS") request = retryFailedPhotos();
      else request = retryPhoto(message.jobId, message.useCurrentDestination);
      break;
    default:
      return undefined;
  }

  request.then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

function getOptions() {
  return chrome.storage.sync.get(DEFAULT_OPTIONS);
}

function migrateOptions() {
  chrome.storage.sync.get(["albumId", "albumName", "optionsSchemaVersion"], (items) => {
    if (chrome.runtime.lastError) {
      return;
    }

    if ((items.optionsSchemaVersion || 0) >= OPTIONS_SCHEMA_VERSION) {
      return;
    }

    chrome.storage.sync.set({
      albumId: typeof items.albumId === "string" ? items.albumId : "",
      albumName: typeof items.albumName === "string" ? items.albumName : "",
      optionsSchemaVersion: OPTIONS_SCHEMA_VERSION
    });
  });
}

async function listPhotosAlbums() {
  const nativeResult = await saveWithNativeHost({ action: "listAlbums" });
  if (!nativeResult.ok) {
    return {
      ok: false,
      error: nativeResult.error || "无法读取 Photos 相册。"
    };
  }

  const albums = Array.isArray(nativeResult.albums) ? nativeResult.albums.filter((album) => {
    return album && typeof album.id === "string" && typeof album.name === "string";
  }) : [];
  return { ok: true, albums };
}

function saveWithNativeHost(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(HOST_NAME, payload, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        resolve({ ok: false, error: error.message });
        return;
      }
      resolve(response || { ok: false, error: "Native helper returned no response." });
    });
  });
}
