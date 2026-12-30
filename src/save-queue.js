const QUEUE_KEY = "cutJobs";
const QUEUE_ALARM = "cut-queue";
const MAX_SUCCESS_RECORDS = 100;
const MAX_CANCELLED_RECORDS = 20;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const PHOTOS_TIMEOUT_MS = 3 * 60_000;
const VIDEO_TIMEOUT_MS = 13 * 60_000;
const DOWNLOAD_RETRY_DELAYS = [1000, 2000, 4000];
const TRANSIENT_DOWNLOAD_ERRORS = new Set([
  "NETWORK_FAILED", "NETWORK_TIMEOUT", "NETWORK_DISCONNECTED", "NETWORK_SERVER_DOWN",
  "SERVER_UNREACHABLE", "SERVER_CONTENT_LENGTH_MISMATCH"
]);
const DUPLICATE_MESSAGES = {
  success: "已保存过",
  pending: "已在队列中",
  uncertain: "上次保存结果待确认，请先检查保存位置，再从 Cut 记录重试。"
};

let queueWrites = Promise.resolve();
let processing = false;
let wakeRequested = false;
let nativeTransfer;
let retryWait;

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state) {
    wakeQueue();
  }
});
chrome.downloads.onErased.addListener(wakeQueue);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === QUEUE_ALARM) {
    wakeQueue();
  }
});
chrome.runtime.onStartup.addListener(wakeQueue);
chrome.runtime.onInstalled.addListener(wakeQueue);
withQueue(updateQueueBadge).catch(console.error);
wakeQueue();

function withQueue(operation) {
  const result = queueWrites.then(async () => {
    const stored = await chrome.storage.local.get({ [QUEUE_KEY]: [] });
    return operation(stored[QUEUE_KEY]);
  });
  queueWrites = result.catch(() => {});
  return result;
}

async function writeQueue(jobs) {
  const expired = new Set(jobs.filter((job) => job.status === "cancelled")
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(MAX_CANCELLED_RECORDS));
  if (expired.size) jobs = jobs.filter((job) => !expired.has(job));
  const successes = jobs.filter((job) => job.status === "success")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const older = successes.slice(MAX_SUCCESS_RECORDS);
  let retained = jobs;
  if (older.length) {
    try {
      await CutGalleryStore.archive(older);
      const archivedIds = new Set(older.map((job) => job.id));
      retained = jobs.filter((job) => !archivedIds.has(job.id));
    } catch (error) {
      // Keep the records in the queue store if the gallery cannot archive them.
      console.error("Cut gallery archive:", error);
    }
  }
  await chrome.storage.local.set({ [QUEUE_KEY]: retained });
  updateQueueBadge(retained);
}

function updateQueueBadge(jobs) {
  const count = jobs.filter((job) => job.status === "failed" || job.status === "uncertain").length;
  chrome.action.setBadgeText({ text: count > 99 ? "99+" : count ? String(count) : "" }).catch(console.error);
  chrome.action.setBadgeBackgroundColor({ color: "#B42318" }).catch(console.error);
}

async function ensureQueueAlarm() {
  if (!await chrome.alarms.get(QUEUE_ALARM)) {
    await chrome.alarms.create(QUEUE_ALARM, { periodInMinutes: 1 });
  }
}

async function getDestination({ libraryOnly = false } = {}) {
  const options = await getOptions();
  if (libraryOnly || options.mode === "photos") {
    return {
      mode: "photos",
      albumId: libraryOnly ? "" : options.albumId || "",
      albumName: libraryOnly ? "" : options.albumName || "",
      keepFile: Boolean(options.keepFileAfterPhotosImport)
    };
  }
  return {
    mode: "download",
    subdirectory: XPhotoSaverUrlUtils.sanitizeFilenamePart(options.subdirectory || DEFAULT_OPTIONS.subdirectory)
  };
}

function getJobMediaKey(job) {
  return job.kind === "video" ? job.mediaKey : XPhotoSaverUrlUtils.getMediaKey(job.thumbnail || job.url);
}

async function findDuplicate(jobs, mediaKey, retryJobId) {
  if (!mediaKey) return "";

  const matching = jobs.filter((job) => job.id !== retryJobId && job.status !== "failed" && getJobMediaKey(job) === mediaKey);
  if (matching.some((job) => job.status === "success")) return "success";
  if (matching.some((job) => job.status === "queued" || job.status === "saving")) return "pending";
  if (await CutGalleryStore.hasSaved(mediaKey)) return "success";
  return matching.some((job) => job.status === "uncertain") ? "uncertain" : "";
}

function safeSourcePage(pageUrl) {
  if (!XPhotoSaverUrlUtils.getPlatformFromPageUrl(pageUrl)) {
    return "";
  }
  const url = new URL(pageUrl);
  return url.protocol === "https:" ? url.origin + url.pathname : "";
}

async function enqueuePhoto(srcUrl, pageUrl, origin, saveOptions) {
  const { results } = await enqueuePhotos([{ ...saveOptions?.video, srcUrl, pageUrl }], origin, saveOptions);
  const [result] = results;
  if (!result.ok) throw new Error(result.error);
  return result;
}

async function enqueuePhotos(photos, origin, saveOptions) {
  if (!Array.isArray(photos) || !photos.length) throw new Error("没有找到要保存的图片或视频。");

  const result = await withQueue(async (jobs) => {
    const results = [];
    let destination;
    for (const photo of photos) {
      let job;
      try {
        job = createPhotoJob(photo, origin);
        const mediaKey = getJobMediaKey(job);
        if (!mediaKey) throw new Error("无法识别这张图片的资源地址。");
        const duplicate = await findDuplicate(jobs, mediaKey);
        if (duplicate === "uncertain") throw new Error(DUPLICATE_MESSAGES[duplicate]);
        if (duplicate) {
          results.push({ ok: true, duplicate: true, message: DUPLICATE_MESSAGES[duplicate] });
          continue;
        }
      } catch (error) {
        results.push({ ok: false, error: error.message });
        continue;
      }

      destination ??= await getDestination(saveOptions);
      job.destination = destination;
      jobs.push(job);
      results.push({ ok: true, jobId: job.id });
    }
    if (destination) {
      await ensureQueueAlarm();
      await writeQueue(jobs);
    }
    return { ok: true, results };
  });
  wakeQueue();
  return result;
}

function videoPoster(input, platform) {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
    if (platform === "x" && url.hostname === "pbs.twimg.com") return url.href;
    if (platform === "bsky" && url.hostname === "video.bsky.app" && url.pathname.endsWith("/thumbnail.jpg")) return url.href;
    if (["instagram", "threads"].includes(platform) && XPhotoSaverUrlUtils.getMediaKey(input).startsWith("meta:")) return url.href;
  } catch { /* not all videos have a stable cover */ }
  return "";
}

function createPhotoJob({ srcUrl, pageUrl: sourcePage, kind, poster, mediaId, audioUrl }, origin) {
  const pageUrl = safeSourcePage(sourcePage || origin?.documentUrl);
  const video = kind === "video";
  const media = video ? XPhotoSaverUrlUtils.normalizeVideoUrl(srcUrl, pageUrl, mediaId) :
    XPhotoSaverUrlUtils.normalizeMediaImageUrl(srcUrl, pageUrl);
  const extra = {};
  let thumbnail;
  if (video) {
    thumbnail = videoPoster(poster, media.platform);
    extra.kind = "video";
    extra.mediaKey = media.mediaKey;
    if (media.hls) extra.hls = true;
    if (audioUrl && ["instagram", "threads"].includes(media.platform)) {
      extra.audioUrl = XPhotoSaverUrlUtils.normalizeVideoUrl(audioUrl, pageUrl).url;
    }
  } else {
    const preview = new URL(media.url);
    if (media.platform === "x") preview.searchParams.set("name", "small");
    if (media.platform === "bsky") preview.pathname = preview.pathname.replace("/img/feed_fullsize/", "/img/feed_thumbnail/");
    thumbnail = preview.href;
  }

  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    ...extra,
    platform: media.platform,
    url: media.url,
    thumbnail,
    pageUrl,
    filename: XPhotoSaverUrlUtils.makeImageFilename({
      platform: media.platform,
      statusId: XPhotoSaverUrlUtils.getPostIdFromPageUrl(pageUrl),
      mediaId: media.mediaId,
      extension: media.extension
    }),
    origin,
    status: "queued",
    retries: 0,
    createdAt: now,
    updatedAt: now
  };
}

function usesNativeHost(job) {
  return job.destination.mode === "photos" || job.hls || job.audioUrl;
}

function downloadSize(item) {
  return [item.fileSize, item.bytesReceived, item.totalBytes].find((n) => Number.isSafeInteger(n) && n > 0);
}

// Older successful jobs kept a thumbnail and (for Chrome) a download ID.
// Only query a single image on request. Never use thumbnail bytes as the original size.
async function lookupPhotoSize(jobId) {
  const job = await withQueue((jobs) => jobs.find((item) => item.id === jobId));
  if (job?.status !== "success" || job.kind === "video" || !job.thumbnail) {
    throw new Error("这条记录无法查询原图大小。");
  }
  if (job.sizeBytes > 0) return { ok: true, sizeBytes: job.sizeBytes };
  let sizeBytes;
  if (Number.isInteger(job.downloadId)) {
    const [item] = await chrome.downloads.search({ id: job.downloadId });
    if (item?.state === "complete" && XPhotoSaverUrlUtils.getMediaKey(item.url) === getJobMediaKey(job)) {
      sizeBytes = downloadSize(item);
    }
  }
  const sizeFromSource = !sizeBytes;
  if (sizeFromSource) {
    try {
      const original = XPhotoSaverUrlUtils.normalizeMediaImageUrl(job.thumbnail, job.pageUrl);
      const url = new URL(original.url);
      if (url.username || url.password || url.port) throw new Error();
      const response = await fetch(url, {
        method: "HEAD", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(8000)
      });
      sizeBytes = Number(response.headers.get("content-length"));
      if (response.status !== 200 || !/^image\//i.test(response.headers.get("content-type")) ||
          !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error();
    } catch {
      throw new Error("无法查询原图大小，链接可能已过期或服务器未提供文件长度。");
    }
  }
  await withQueue(async (jobs) => {
    const current = jobs.find((item) => item.id === jobId);
    if (!current || current.sizeBytes) return;
    current.sizeBytes = sizeBytes;
    if (sizeFromSource) current.sizeFromSource = true;
    await writeQueue(jobs);
  });
  return { ok: true, sizeBytes };
}

async function cancelPhoto(jobId) {
  await withQueue(async (jobs) => {
    const job = jobs.find((item) => item.id === jobId);
    if (!job || !["queued", "saving"].includes(job.status)) {
      throw new Error("这项任务已结束。");
    }
    if (job.cancelRequested) return;
    if (job.status === "queued") {
      Object.assign(job, { status: "cancelled", updatedAt: Date.now() });
    } else {
      // A request is not a cancellation until the downloader confirms it.
      // A completed file or a Photos import already in progress can win the race.
      if (usesNativeHost(job)) {
        if (nativeTransfer?.id !== jobId || !nativeTransfer.cancellable) {
          throw new Error("当前阶段无法取消保存。");
        }
        nativeTransfer.port.postMessage({ action: "cancel" });
      }
      job.cancelRequested = true;
    }
    await writeQueue(jobs);
  });
  if (retryWait?.id === jobId) retryWait.end();
  wakeQueue();
  return { ok: true };
}

async function retryPhoto(jobId, useCurrentDestination) {
  const result = await withQueue(async (jobs) => {
    const job = jobs.find((item) => item.id === jobId);
    if (!job || !["failed", "uncertain", "cancelled"].includes(job.status)) {
      throw new Error("这条记录当前无法重试。");
    }

    const duplicate = await findDuplicate(jobs, getJobMediaKey(job), job.id);
    if (duplicate) throw new Error(DUPLICATE_MESSAGES[duplicate]);

    const destination = useCurrentDestination ? await getDestination() : job.destination;
    await ensureQueueAlarm();
    await writeQueue([...jobs.filter((item) => item.id !== jobId), prepareRetry(job, destination)]);
    return { ok: true, jobId };
  });
  wakeQueue();
  return result;
}

async function retryFailedPhotos() {
  const result = await withQueue(async (jobs) => {
    const blockingJobs = jobs.filter((job) => job.status !== "failed");
    const retained = [];
    const retries = [];
    let skippedCount = 0;

    for (const job of jobs) {
      if (job.status !== "failed") {
        retained.push(job);
        continue;
      }
      if (await findDuplicate(blockingJobs, getJobMediaKey(job))) {
        retained.push(job);
        skippedCount += 1;
        continue;
      }

      const retry = prepareRetry(job);
      retries.push(retry);
      blockingJobs.push(retry);
    }

    if (retries.length) {
      await ensureQueueAlarm();
      await writeQueue([...retained, ...retries]);
    }
    return { ok: true, retriedCount: retries.length, skippedCount };
  });
  if (result.retriedCount) {
    wakeQueue();
  }
  return result;
}

function prepareRetry(job, destination = job.destination) {
  const retry = {
    ...job,
    destination,
    status: "queued",
    retries: job.retries + 1,
    updatedAt: Date.now()
  };
  delete retry.error;
  delete retry.downloadId;
  delete retry.startedAt;
  delete retry.retryAt;
  delete retry.autoRetries;
  delete retry.sizeBytes;
  return retry;
}

function wakeQueue() {
  wakeRequested = true;
  if (!processing) {
    void processQueue();
  }
}

async function processQueue() {
  processing = true;
  try {
    while (wakeRequested) {
      wakeRequested = false;
      const job = await withQueue(async (jobs) => {
        const active = jobs.find((item) => item.status === "saving");
        if (active) {
          await ensureQueueAlarm();
          return { ...active, resumed: true };
        }

        const next = jobs.find((item) => item.status === "queued");
        if (!next) {
          await chrome.alarms.clear(QUEUE_ALARM);
          return null;
        }
        await ensureQueueAlarm();
        Object.assign(next, { status: "saving", startedAt: Date.now(), updatedAt: Date.now() });
        await writeQueue(jobs);
        return next;
      });
      if (job) {
        await processJob(job);
      }
    }
  } catch (error) {
    // The alarm or next extension event can recover after a storage/API failure.
    console.error("Cut queue:", error);
  } finally {
    processing = false;
    if (wakeRequested) {
      wakeQueue();
    }
  }
}

async function processJob(job) {
  if (job.cancelRequested && !usesNativeHost(job)) {
    return cancelBrowserDownload(job);
  }
  if (job.retryAt) {
    await retryBrowserDownload(job);
    return;
  }
  if (Number.isInteger(job.downloadId)) {
    await reconcileDownload(job);
    return;
  }

  if (job.resumed) {
    await finishJob(job, "uncertain", "保存中断，无法确认文件是否已保存。请先检查保存位置。");
    return;
  }

  if (usesNativeHost(job)) {
    // The helper retries individual transfers before importing. Never replay
    // an entire native request here, particularly after a port disconnect.
    const result = await importQueuedPhoto(job).catch((error) => ({ error: error.message }));
    if (result.sizeBytes) job.sizeBytes = result.sizeBytes;
    if (result.ok && (job.destination.mode === "photos" ? result.imported : result.downloaded)) {
      await finishJob(job, "success");
    } else if (result.cancelled) {
      await finishJob(job, "cancelled");
    } else {
      const status = result.uncertain ? "uncertain" : "failed";
      await finishJob(job, status, describeFailure(job, result.error));
    }
    return;
  }

  await startBrowserDownload(job);
}

async function startBrowserDownload(job) {
  try {
    job.downloadId = await chrome.downloads.download({
      url: job.url,
      filename: `${job.destination.subdirectory}/${job.filename}`,
      saveAs: false,
      conflictAction: "uniquify"
    });
  } catch (error) {
    return handleDownloadError(job, error.message);
  }
  if (!await saveDownloadState(job)) return;
  // A small file can finish before its ID is recorded.
  await reconcileDownload(job);
}

function saveDownloadState(job) {
  return withQueue(async (jobs) => {
    const current = jobs.find((item) => item.id === job.id);
    // Always record a newly issued ID, even if cancellation arrived while
    // Chrome was starting the transfer. Never start/resume a retry afterwards.
    if (current.cancelRequested) {
      if (Number.isInteger(job.downloadId) && current.downloadId !== job.downloadId) {
        current.downloadId = job.downloadId;
        await writeQueue(jobs);
      }
      return false;
    }
    for (const key of ["downloadId", "retryAt", "autoRetries"]) {
      if (job[key] === undefined) delete current[key];
      else current[key] = job[key];
    }
    await writeQueue(jobs);
    return true;
  });
}

function downloadDeadline(job) {
  return job.startedAt + (job.kind === "video" ? VIDEO_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS);
}

async function handleDownloadError(job, error) {
  if (error === "USER_CANCELED") return finishJob(job, "cancelled");
  const count = job.autoRetries || 0;
  const delay = DOWNLOAD_RETRY_DELAYS[count] || 0;
  const retryAt = Date.now() + delay;
  if (!TRANSIENT_DOWNLOAD_ERRORS.has(error) || !delay || retryAt >= downloadDeadline(job)) {
    return finishJob(job, "failed", describeFailure(job, error));
  }
  // Persist the backoff before waiting. Keep the same job, destination and
  // overall timeout even if the worker is restarted during the delay.
  job.autoRetries = count + 1;
  job.retryAt = retryAt;
  await saveDownloadState(job);
  wakeRequested = true;
}

async function retryBrowserDownload(job) {
  const wait = job.retryAt - Date.now();
  if (wait > 0) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(wait, DOWNLOAD_RETRY_DELAYS.at(-1)));
      retryWait = { id: job.id, end: () => { clearTimeout(timer); resolve(); } };
    });
    retryWait = null;
  }
  delete job.retryAt;
  if (Number.isInteger(job.downloadId)) {
    // The user or browser may already have resumed, cancelled or finished it.
    const [item] = await chrome.downloads.search({ id: job.downloadId });
    if (item?.state !== "interrupted" || !TRANSIENT_DOWNLOAD_ERRORS.has(item.error)) {
      job.autoRetries -= 1;
      if (!await saveDownloadState(job)) return;
      return reconcileDownload(job);
    }
    if (item.canResume && Date.now() < downloadDeadline(job)) {
      if (!await saveDownloadState(job)) return;
      // Re-check the actual state even if Chrome refuses to resume the item.
      await chrome.downloads.resume(job.downloadId).catch(() => {});
      return reconcileDownload(job);
    }
  }
  if (Date.now() >= downloadDeadline(job)) return finishJob(job, "failed", "下载超时，请重试。");
  // Record that the prior download is no longer active before creating a new
  // one. If the worker stops before it records the new ID, do not duplicate it.
  delete job.downloadId;
  if (!await saveDownloadState(job)) return;
  return startBrowserDownload(job);
}

async function cancelBrowserDownload(job) {
  if (!Number.isInteger(job.downloadId)) {
    // A failed launch in backoff never started a transfer. Otherwise a worker
    // restart could have lost an ID between starting and persisting a download.
    if (job.retryAt) return finishJob(job, "cancelled");
    return finishJob(job, "uncertain", "无法确认下载结果，请检查下载目录。");
  }
  const id = job.downloadId;
  let [item] = await chrome.downloads.search({ id });
  if (item?.state === "in_progress" || item?.canResume) {
    await chrome.downloads.cancel(id).catch(() => {});
    [item] = await chrome.downloads.search({ id });
  }
  if (item?.state === "complete") return finishDownload(job, item);
  if (item?.state === "interrupted") return finishJob(job, "cancelled");
  return finishJob(job, "uncertain", "未能确认下载已取消，请检查 Chrome 下载记录。");
}

async function reconcileDownload(job) {
  const [item] = await chrome.downloads.search({ id: job.downloadId });
  if (item?.state === "complete") {
    await finishDownload(job, item);
  } else if (item?.state === "interrupted") {
    await handleDownloadError(job, item.error);
  } else if (!item) {
    await finishJob(job, "uncertain", "找不到下载记录，请先检查下载目录。");
  } else if (Date.now() >= downloadDeadline(job)) {
    // Recheck after cancellation in case Chrome finished just before it arrived.
    await chrome.downloads.cancel(job.downloadId);
    const [finalItem] = await chrome.downloads.search({ id: job.downloadId });
    if (finalItem?.state === "complete") {
      await finishDownload(job, finalItem);
    } else if (finalItem?.state === "interrupted") {
      await finishJob(job, "failed", "下载超时，请重试。");
    } else {
      await finishJob(job, "uncertain", "下载超时，请先检查下载目录。");
    }
  }
}

function finishDownload(job, item) {
  if (job.kind === "video" && (/^(text\/|image\/|application\/(json|.*mpegurl))/i.test(item.mime) || item.fileSize === 0)) {
    return finishJob(job, "failed", "下载结果不是有效视频，请打开原帖重新 Cut。");
  }
  job.sizeBytes = downloadSize(item);
  return finishJob(job, "success");
}

async function finishJob(job, status, error = "") {
  await withQueue(async (jobs) => {
    const current = jobs.find((item) => item.id === job.id);
    Object.assign(current, { status, error, updatedAt: Date.now() });
    delete current.cancelRequested;
    delete current.retryAt;
    if (job.autoRetries) current.autoRetries = job.autoRetries;
    if (Number.isSafeInteger(job.sizeBytes) && job.sizeBytes > 0) current.sizeBytes = job.sizeBytes;
    if (status === "success") {
      delete current.url;
      delete current.audioUrl;
      if (current.kind !== "video") delete current.mediaKey;
      delete current.origin;
    }
    await writeQueue(jobs);
  });
  if (status === "success") {
    notifyOrigin(job.origin, { type: "X_SAVE_RESULT", result: { ok: true, kind: job.kind } });
  }
  wakeRequested = true;
}

function describeFailure(job, error) {
  const detail = String(error || "").replace(/https?:\/\/[^\s"'<>]+/g, "[媒体链接]").slice(0, 240);
  if (/curl exit 35\b/i.test(detail)) return "无法与媒体服务器建立安全连接，请检查网络后重试。";
  if (/curl exit 60\b|TLS certificate error|SERVER_CERT_PROBLEM/i.test(detail)) return "媒体服务器的证书验证失败，已停止下载。";
  if (/curl exit 63\b|FILE_TOO_LARGE|Video track is too large/i.test(detail)) return "文件超过大小限制，已停止下载。";
  if (TRANSIENT_DOWNLOAD_ERRORS.has(detail)) return "下载时网络连接中断，请检查网络后重试。";
  if (job.kind === "video") {
    if (/ffmpeg is required/i.test(detail)) return "合并视频需要 FFmpeg，请安装后重试。";
    if (/only .*image CDN|only .*photo media|did not return an image|unsupported action|unknown action/i.test(detail)) return "请更新本机 Photos 助手以支持视频。";
    if (/encrypted|live or unfinished/i.test(detail)) return "暂不支持加密视频或直播。";
    if (/\b(403|404|410)\b|SERVER_(FORBIDDEN|BAD_CONTENT|UNAUTHORIZED)/i.test(detail)) return "视频链接可能已过期，请打开原帖重新 Cut。";
  }
  if (/host not found|specified native messaging host|access to the specified native messaging/i.test(detail)) {
    return "无法连接 Photos 助手，请检查助手是否已安装并授权。";
  }
  if (/album no longer exists/i.test(detail)) {
    return "原相册已删除。请在设置里选择相册，再按当前设置重试。";
  }
  if (/not authorized|not permitted|-1743\b/i.test(detail)) {
    return "Photos 导入权限不足，请检查 macOS 的自动化权限后重试。";
  }
  if (/IncompleteRead|Image download incomplete/i.test(detail)) {
    return "原图未下载完整，请重试。";
  }
  if (job.platform === "bsky" && /Only X, Threads, and Instagram image CDN URLs/i.test(detail)) {
    return "请更新 Photos 助手以支持 Bluesky，然后重试。";
  }
  if (job.platform !== "x" && (/\b(403|404|410)\b|SERVER_(FORBIDDEN|BAD_CONTENT|UNAUTHORIZED)/i.test(detail))) {
    return "图片链接可能已过期，请打开原帖重新 Cut。";
  }
  return detail || "保存失败，请重试。";
}

function importQueuedPhoto(job) {
  // A native port keeps the worker alive while Photos downloads and imports.
  let reported = false;
  let transferTotal;
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(HOST_NAME);
    nativeTransfer = { id: job.id, port, cancellable: false };
    const downloadOnly = job.destination.mode === "download";
    const check = downloadOnly ? "下载目录" : "图库";
    const timer = setTimeout(() => {
      port.disconnect();
      resolve({ uncertain: true, error: "保存超时，请先检查" + check + "。" });
    }, job.kind === "video" ? VIDEO_TIMEOUT_MS : PHOTOS_TIMEOUT_MS);
    port.onMessage.addListener((response) => {
      if (nativeTransfer?.port !== port) return;
      // Progress frames keep the same port and deadline. Only the final
      // response can complete the job. Keep transient counts out of cutJobs.
      if (response?.type === "progress") {
        const { stage, completed, total, unit } = response;
        if (!["downloading", "merging", "importing", "retrying"].includes(stage)) return;
        const cutProgress = { jobId: job.id, startedAt: job.startedAt, stage, completed, total, unit };
        nativeTransfer.cancellable = response.cancellable === true && stage !== "importing";
        if (nativeTransfer.cancellable) cutProgress.cancellable = true;
        if (stage === "retrying") {
          cutProgress.attempt = response.attempt;
          cutProgress.delay = response.delay;
          job.autoRetries = Math.max(job.autoRetries || 0, response.attempt);
          // A direct GET restarts from zero. Keep its known length, not the
          // bytes from the failed attempt that the helper just discarded.
          if (transferTotal && !unit) cutProgress.totalBytes = transferTotal;
        }
        if (unit === "bytes" && Number.isSafeInteger(total)) transferTotal = total;
        for (const key of ["downloadedBytes", "totalBytes", "estimatedTotalBytes"]) {
          if (Number.isSafeInteger(response[key]) && response[key] >= 0) cutProgress[key] = response[key];
        }
        if (Number.isSafeInteger(response.sizeBytes) && response.sizeBytes > 0) {
          cutProgress.sizeBytes = job.sizeBytes = response.sizeBytes;
        }
        reported = true;
        chrome.storage.session.set({ cutProgress }).catch(console.error);
        return;
      }
      clearTimeout(timer);
      port.disconnect();
      if (response?.ok === false && /osascript.*timed out/i.test(response.error || "")) {
        resolve({ uncertain: true, error: "Photos 导入超时，请先检查图库。" });
      } else {
        resolve(response || {});
      }
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      const error = chrome.runtime.lastError?.message || "";
      const missing = /host not found|specified native messaging host/i.test(error);
      resolve(missing ? { error } : {
        uncertain: true,
        error: "Photos 助手连接中断，请先检查" + check + "。"
      });
    });
    try {
      port.postMessage({
        reportProgress: true,
        allowCancel: true,
        ...(job.kind === "video" ? { kind: "video", audioUrl: job.audioUrl } : {}),
        ...(downloadOnly ? { action: "downloadVideo", subdirectory: job.destination.subdirectory } : {}),
        url: job.url,
        filename: job.filename,
        albumId: job.destination.albumId,
        albumName: job.destination.albumName,
        keepFile: job.destination.keepFile
      });
    } catch (error) {
      clearTimeout(timer);
      port.disconnect();
      resolve({ uncertain: true, error: error.message });
    }
  }).finally(() => {
    nativeTransfer = null;
    if (reported) return chrome.storage.session.remove("cutProgress").catch(console.error);
  });
}

function notifyOrigin(origin, message) {
  if (!Number.isInteger(origin?.tabId)) {
    return;
  }
  const target = origin.documentId ? { documentId: origin.documentId } : { frameId: origin.frameId ?? 0 };
  chrome.tabs.sendMessage(origin.tabId, { ...message, documentUrl: origin.documentUrl }, target).catch(() => {});
}
