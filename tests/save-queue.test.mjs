import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const urlUtils = readFileSync(new URL("../src/url-utils.js", import.meta.url), "utf8");
const queue = readFileSync(new URL("../src/save-queue.js", import.meta.url), "utf8");
const background = readFileSync(new URL("../src/background.js", import.meta.url), "utf8");
const pageUrl = "https://x.com/example/status/123";
const origin = { tabId: 8, documentId: "test-document", documentUrl: pageUrl };
const photoUrl = (id) => `https://pbs.twimg.com/media/${id}?format=jpg&name=small`;

function event() {
  const listeners = [];
  return {
    addListener: (listener) => listeners.push(listener),
    emit: (...args) => listeners.forEach((listener) => listener(...args))
  };
}

function startWorker(stored = [], mode = "photos", { archive = async () => {}, hasSaved = async () => false, fetch } = {}) {
  let jobs = structuredClone(stored);
  let alarm;
  const imports = [];
  const notices = [];
  const session = {};
  const waits = [];
  const resumed = [];
  const downloads = new Map();
  const changed = event();
  const options = { mode, subdirectory: "X Images", albumId: "first", albumName: "First" };
  const chrome = {
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    contextMenus: { onClicked: event() },
    alarms: {
      get: async () => alarm,
      create: async (name) => { alarm = { name }; },
      clear: async () => { alarm = undefined; },
      onAlarm: event()
    },
    downloads: {
      download: async (config) => {
        const id = downloads.size + 1;
        downloads.set(id, { config, state: "in_progress" });
        return id;
      },
      search: async ({ id }) => downloads.has(id) ? [downloads.get(id)] : [],
      cancel: async (id) => {
        Object.assign(downloads.get(id), { state: "interrupted", error: "USER_CANCELED", canResume: false });
        changed.emit({ id, state: { current: "interrupted" } });
      },
      resume: async (id) => {
        resumed.push(id);
        downloads.get(id).state = "in_progress";
      },
      onChanged: changed,
      onErased: event()
    },
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`,
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      connectNative: () => {
        const port = {
          onMessage: event(),
          onDisconnect: event(),
          disconnect: () => {},
          postMessage: (payload) => {
            imports.push({ payload, reply: (result) => port.onMessage.emit(result), interrupt: () => port.onDisconnect.emit() });
          }
        };
        return port;
      }
    },
    storage: {
      session: {
        set: async (items) => Object.assign(session, structuredClone(items)),
        remove: async (key) => { delete session[key]; }
      },
      sync: {
        get: async (_keys, callback) => {
          if (callback) return callback({ optionsSchemaVersion: 5 });
          return { ...options };
        }
      },
      local: {
        get: async () => ({ cutJobs: structuredClone(jobs) }),
        set: async ({ cutJobs }) => { jobs = structuredClone(cutJobs); }
      }
    },
    tabs: {
      sendMessage: async (tabId, message, target) => { notices.push({ tabId, message, target }); }
    }
  };
  const api = runInNewContext([urlUtils, queue, background, "({ enqueuePhoto, retryPhoto, retryFailedPhotos, cancelPhoto, lookupPhotoSize })"].join("\n"), {
    chrome,
    fetch,
    AbortSignal,
    importScripts: () => {},
    CutGalleryStore: { archive, hasSaved },
    crypto: { randomUUID },
    URL,
    console,
    setTimeout: (fn, ms) => {
      if (ms <= 4000) return waits.push({ fn, ms });
      return setTimeout(fn, ms).unref();
    },
    clearTimeout
  });
  return {
    jobs: () => jobs,
    progress: () => session.cutProgress,
    storage: chrome.storage,
    contextClick: chrome.contextMenus.onClicked.emit,
    tabs: chrome.tabs,
    enqueue: (id) => api.enqueuePhoto(photoUrl(id), pageUrl, origin),
    enqueuePhoto: api.enqueuePhoto,
    savePhotos: (photos, libraryOnly = false) => new Promise((resolve) => {
      const sender = { tab: { id: origin.tabId }, documentId: origin.documentId, url: origin.documentUrl };
      chrome.runtime.onMessage.emit({ type: "X_SAVE_PHOTOS", photos, libraryOnly }, sender, resolve);
    }),
    retry: api.retryPhoto,
    retryFailed: api.retryFailedPhotos,
    cancel: api.cancelPhoto,
    lookupSize: api.lookupPhotoSize,
    message: chrome.runtime.onMessage.emit,
    downloadApi: chrome.downloads,
    waits,
    resumed,
    interruptDownload(id, error, canResume = false) {
      Object.assign(downloads.get(id), { state: "interrupted", error, canResume });
      changed.emit({ id, state: { current: "interrupted" } });
    },
    completeDownload(id) {
      downloads.get(id).state = "complete";
      changed.emit({ id, state: { current: "complete" } });
    },
    imports,
    options,
    notices,
    downloads
  };
}

async function waitFor(condition) {
  for (let i = 0; i < 100; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail("Timed out waiting for the queue");
}

test("Cut All snapshots the destination once and commits a whole post in order before processing", async () => {
  const worker = startWorker([], "download");
  let reads = 0;
  worker.storage.sync.get = async () => ({ mode: "download", subdirectory: `Batch-${++reads}` });
  const writes = [];
  const set = worker.storage.local.set;
  worker.storage.local.set = async (value) => {
    writes.push(value.cutJobs.map((job) => job.status));
    await set(value);
  };
  const photos = [1, 2, 3].map((n) => ({ srcUrl: photoUrl(n), pageUrl: pageUrl + "/photo/" + n }));
  const [batch, single] = await Promise.all([worker.savePhotos(photos), worker.enqueue(2)]);
  assert.equal(batch.ok, true);
  assert.equal(single.message, "已在队列中");
  assert.equal(reads, 1);
  assert.deepEqual(writes[0], ["queued", "queued", "queued"]);
  assert.deepEqual(worker.jobs().map((job) => job.id), Array.from(batch.results, (item) => item.jobId));
  assert.deepEqual(worker.jobs().map((job) => job.pageUrl), photos.map((item) => item.pageUrl));
  for (const n of [1, 2, 3]) {
    await waitFor(() => worker.downloads.size === n);
    const { config } = worker.downloads.get(n);
    assert.equal(config.filename, `Batch-1/x-123-${n}.jpg`);
    assert.equal(config.url, photoUrl(n).replace("small", "orig"));
    worker.completeDownload(n);
  }
  await waitFor(() => worker.notices.length === 3);
  assert.ok(worker.notices.every(({ target }) => target.documentId === origin.documentId));
  assert.equal(writes.filter((states) => states.every((status) => status === "queued")).length, 1);
});

test("library batches skip saved, pending, uncertain and invalid items individually and keep other photos", async () => {
  const worker = startWorker([
    { id: "check", status: "uncertain", url: photoUrl("check") },
    { id: "again", status: "failed", url: photoUrl("again") }
  ], "download", { hasSaved: async (key) => key === "x:archive" });
  const photos = ["archive", "again", "check", "again"].map((id) => ({ srcUrl: photoUrl(id), pageUrl }));
  photos.push(
    { srcUrl: "https://example.com/invalid.jpg", pageUrl },
    { srcUrl: "https://cdn.bsky.app/img/feed_thumbnail/plain/did:web:example.com/bafkrei", pageUrl: "https://bsky.app/profile/example.com/post/321" },
    { srcUrl: "https://scontent.fbcdn.net/a.jpg?sig=1", pageUrl: "https://www.threads.com/@test/post/456" },
    { srcUrl: "https://scontent.cdninstagram.com/b.jpg?sig=2", pageUrl: "https://www.instagram.com/p/789/" }
  );
  const { ok, results } = await worker.savePhotos(photos, true);
  assert.equal(ok, true);
  assert.equal(results[0].message, "已保存过");
  assert.ok(results[1].jobId);
  assert.match(results[2].error, /保存结果待确认/);
  assert.equal(results[3].message, "已在队列中");
  assert.equal(results[4].ok, false);
  const added = worker.jobs().slice(2);
  assert.deepEqual(added.map((job) => job.platform), ["x", "bsky", "threads", "instagram"]);
  assert.ok(added.every(({ destination }) => destination.mode === "photos" && !destination.albumId && !destination.albumName));
  assert.equal(added[1].url, photos[5].srcUrl.replace("thumbnail", "fullsize") + "@jpeg");
  assert.equal(added[2].url, photos[6].srcUrl);
  assert.equal(added[3].url, photos[7].srcUrl);
  assert.equal(worker.options.mode, "download");
  await waitFor(() => worker.imports.length === 1);
  assert.equal(worker.imports[0].payload.albumId, "");
});

test("an empty batch or failed queue write never acknowledges individual jobs", async () => {
  const worker = startWorker();
  assert.equal((await worker.savePhotos([])).ok, false);
  worker.storage.local.set = async () => { throw new Error("Storage full"); };
  const result = await worker.savePhotos([1, 2].map((n) => ({ srcUrl: photoUrl(n), pageUrl })));
  assert.equal(result.ok, false);
  assert.equal(result.error, "Storage full");
  assert.equal(result.results, undefined);
  assert.equal(worker.jobs().length, 0);
  assert.equal(worker.imports.length, 0);
});

test("library button bypasses the selected album for one job and shares Cut deduplication", async () => {
  const worker = startWorker();
  worker.options.keepFileAfterPhotosImport = true;
  const library = { libraryOnly: true };
  const [first, duplicate] = await Promise.all([
    worker.enqueuePhoto(photoUrl("library"), pageUrl, origin, library),
    worker.enqueue("library")
  ]);
  assert.ok(first.jobId);
  assert.equal(duplicate.message, "已在队列中");
  await worker.enqueue("regular");
  await waitFor(() => worker.imports.length === 1);
  const { albumId, albumName, keepFile } = worker.imports[0].payload;
  assert.deepEqual({ albumId, albumName, keepFile }, { albumId: "", albumName: "", keepFile: true });
  worker.imports[0].reply({ ok: true, imported: true });
  await waitFor(() => worker.imports.length === 2);
  assert.equal(worker.imports[1].payload.albumId, "first");
  assert.equal(worker.imports[1].payload.albumName, "First");
  worker.imports[1].reply({ ok: true, imported: true });
  await waitFor(() => worker.jobs().every((job) => job.status === "success"));
  assert.equal((await worker.enqueuePhoto(photoUrl("regular"), pageUrl, origin, library)).message, "已保存过");
  assert.equal(worker.jobs().length, 2);
});

test("library button bypasses download mode and preserves the library destination on retry", async () => {
  const worker = startWorker([], "download");
  const { jobId } = await worker.enqueuePhoto(photoUrl("library"), pageUrl, origin, { libraryOnly: true });
  await waitFor(() => worker.imports.length === 1);
  assert.equal(worker.downloads.size, 0);
  assert.deepEqual(worker.jobs()[0].destination, { mode: "photos", albumId: "", albumName: "", keepFile: false });
  worker.imports[0].reply({ ok: false, error: "network failure" });
  await waitFor(() => worker.jobs()[0].status === "failed");
  await worker.retry(jobId, false);
  await waitFor(() => worker.imports.length === 2);
  assert.equal(worker.imports[1].payload.albumId, "");
  worker.imports[1].reply({ ok: true, imported: true });
  await worker.enqueue("download");
  await waitFor(() => worker.downloads.size === 1);
  assert.equal(worker.jobs()[1].destination.mode, "download");
  worker.completeDownload(1);
  await waitFor(() => worker.jobs().every((job) => job.status === "success"));
});

test("Bluesky sends a full-size JPEG to Photos and recognizes its thumbnail after restart", async () => {
  const worker = startWorker();
  const post = "https://bsky.app/profile/example.com/post/3n2m24be4e223";
  const thumb = "https://cdn.bsky.app/img/feed_thumbnail/plain/did:web:example.com/bafkreiphoto";
  const full = thumb.replace("feed_thumbnail", "feed_fullsize");
  await worker.enqueuePhoto(thumb, post + "?ref=feed", origin);
  await waitFor(() => worker.imports.length === 1);
  assert.equal(worker.imports[0].payload.url, full + "@jpeg");
  assert.equal(worker.imports[0].payload.filename, "bsky-3n2m24be4e223-bafkreiphoto.jpg");
  assert.equal((await worker.enqueuePhoto(full, post, origin)).message, "已在队列中");
  worker.imports[0].reply({ ok: true, imported: true });
  await waitFor(() => worker.jobs()[0].status === "success");
  const [saved] = worker.jobs();
  assert.equal(saved.thumbnail, thumb + "@jpeg");
  assert.equal(saved.pageUrl, post);
  assert.equal(saved.platform, "bsky");
  const restarted = startWorker([saved], "download");
  assert.equal((await restarted.enqueuePhoto(full + "@webp", post, origin)).message, "已保存过");
  assert.equal(restarted.downloads.size, 0);
});

test("ten rapid clicks are accepted before the first Photos import finishes", async () => {
  const worker = startWorker();
  const accepted = await Promise.all(Array.from({ length: 10 }, (_, i) => worker.enqueue(`photo${i}`)));
  assert.equal(accepted.filter(({ jobId }) => jobId).length, 10);
  await waitFor(() => worker.imports.length === 1);
  assert.equal(worker.jobs().filter((job) => job.status === "queued").length, 9);
  assert.equal(worker.notices.length, 0);
  assert.equal((await worker.enqueue("photo0")).duplicate, true);

  worker.options.albumId = "second";
  worker.imports[0].reply({ ok: false, error: "network failure" });
  await waitFor(() => worker.imports.length === 2);
  const failed = worker.jobs()[0];
  assert.equal(failed.status, "failed");
  assert.equal(worker.imports[1].payload.albumId, "first");

  await worker.retry(failed.id, true);
  assert.equal(worker.jobs().length, 10);
  const retry = worker.jobs().at(-1);
  assert.equal(retry.id, failed.id);
  assert.equal(retry.retries, 1);
  assert.equal(retry.destination.albumId, "second");

  for (let i = 1; i <= 10; i += 1) {
    await waitFor(() => worker.imports.length === i + 1);
    worker.imports[i].reply({ ok: true, imported: true });
  }
  await waitFor(() => worker.jobs().every((job) => job.status === "success"));
  assert.equal(worker.imports[10].payload.albumId, "second");
  assert.equal(worker.notices.length, 10);
  assert.equal(worker.notices[0].target.documentId, origin.documentId);
});

test("Chrome download ID alone does not mark a job successful", async () => {
  const worker = startWorker([], "download");
  await worker.enqueue("download-a");
  await worker.enqueue("download-b");
  await waitFor(() => worker.jobs()[0].downloadId === 1);
  assert.equal(worker.jobs()[0].status, "saving");
  assert.equal(worker.downloads.get(1).config.saveAs, false);
  assert.equal(worker.downloads.size, 1);
  assert.equal(worker.notices.length, 0);

  worker.completeDownload(1);
  await waitFor(() => worker.jobs()[1].downloadId === 2);
  assert.equal(worker.jobs()[0].status, "success");
  assert.equal(worker.notices.length, 1);
});

test("a new worker preserves pending jobs and flags an unconfirmed Photos import", async () => {
  const original = startWorker();
  await original.enqueue("before-restart");
  await original.enqueue("after-restart");
  await waitFor(() => original.imports.length === 1);

  const restarted = startWorker(original.jobs());
  await waitFor(() => restarted.imports.length === 1);
  assert.equal(restarted.jobs()[0].status, "uncertain");
  assert.match(restarted.imports[0].payload.url, /after-restart/);
  assert.equal(restarted.notices.length, 0);
  await assert.rejects(restarted.enqueue("before-restart"), /保存结果待确认/);
  await restarted.retry(restarted.jobs()[0].id, false);
  assert.equal(restarted.jobs().find((job) => job.thumbnail === photoUrl("before-restart")).status, "queued");
});

test("one resource has one job across tabs, destinations, URL variants and restarts", async () => {
  const worker = startWorker();
  const first = worker.enqueue("same");
  const variantUrl = "https://pbs.twimg.com/media/same.png?name=large";
  const otherPage = "https://twitter.com/another/status/456/photo/2";
  const repeated = worker.enqueuePhoto(variantUrl, otherPage, { ...origin, tabId: 9 });

  assert.ok((await first).jobId);
  assert.equal((await repeated).message, "已在队列中");
  await waitFor(() => worker.imports.length === 1);
  worker.options.albumId = "second";
  assert.equal((await worker.enqueue("same")).message, "已在队列中");

  worker.imports[0].reply({ ok: true, imported: true });
  await waitFor(() => worker.jobs()[0].status === "success");
  assert.equal((await worker.enqueuePhoto(variantUrl, otherPage)).message, "已保存过");
  assert.equal(worker.jobs().length, 1);
  assert.equal(worker.notices.length, 1);

  const restarted = startWorker(worker.jobs(), "download");
  assert.equal((await restarted.enqueue("same")).message, "已保存过");
  assert.equal(restarted.downloads.size, 0);
  assert.ok((await restarted.enqueue("different")).jobId);
  await waitFor(() => restarted.downloads.size === 1);
});

test("archived saves block new jobs and retries while failed jobs can be cut again", async () => {
  const destination = { mode: "photos", albumId: "first", albumName: "First" };
  const worker = startWorker([
    { id: "old-failure", status: "failed", url: photoUrl("archive"), destination },
    { id: "new-failure", status: "failed", url: photoUrl("recovery"), destination }
  ], "photos", { hasSaved: async (mediaKey) => mediaKey === "x:archive" });

  assert.equal((await worker.enqueue("archive")).message, "已保存过");
  await assert.rejects(worker.retry("old-failure", false), /已保存过/);
  assert.equal(worker.jobs().length, 2);
  assert.equal(worker.imports.length, 0);
  assert.ok((await worker.enqueue("recovery")).jobId);
  await waitFor(() => worker.imports.length === 1);
});

test("batch retry queues failures once, keeps original albums and skips saved or pending duplicates", async () => {
  const destination = { mode: "photos", albumId: "original", albumName: "Original" };
  function record(id, status, mediaId = id, target = destination) {
    return {
      id, status, destination: target,
      thumbnail: photoUrl(mediaId), filename: `${id}.jpg`,
      ...(status !== "success" && { url: photoUrl(mediaId) }),
      createdAt: 1, updatedAt: 1, retries: 0,
      ...(status === "failed" && { error: "Network error", downloadId: 10, startedAt: 1 })
    };
  }
  const worker = startWorker([
    record("failed-a", "failed", "a"),
    record("already-queued", "queued", "b"),
    record("failed-b", "failed", "b"),
    record("failed-a-again", "failed", "a"),
    record("failed-other-album", "failed", "a", { ...destination, albumId: "other" }),
    record("failed-c", "failed", "c", { ...destination, albumId: "other" }),
    record("uncertain", "uncertain"),
    record("successful", "success"),
    record("failed-already-saved", "failed", "successful"),
    record("failed-already-archived", "failed", "archive")
  ], "photos", { hasSaved: async (mediaKey) => mediaKey === "x:archive" });

  const [first, repeated] = await Promise.all([worker.retryFailed(), worker.retryFailed()]);
  assert.equal(first.retriedCount, 2);
  assert.equal(first.skippedCount, 5);
  assert.equal(repeated.retriedCount, 0);
  await waitFor(() => worker.imports.length === 1);
  assert.equal(worker.imports[0].payload.url, photoUrl("b"));
  assert.deepEqual(worker.jobs().filter((job) => job.status === "queued").map((job) => job.id),
    ["failed-a", "failed-c"]);
  for (const job of worker.jobs().filter((job) => job.status === "queued")) {
    assert.equal(job.retries, 1);
    assert.equal(job.error, undefined);
    assert.equal(job.downloadId, undefined);
    assert.equal(job.startedAt, undefined);
  }
  assert.equal(worker.jobs().find((job) => job.id === "uncertain").status, "uncertain");
  assert.equal(worker.jobs().find((job) => job.id === "successful").status, "success");
  assert.equal(worker.jobs().filter((job) => job.status === "failed").length, 5);

  worker.imports[0].reply({ ok: true, imported: true });
  await waitFor(() => worker.imports.length === 2);
  assert.equal(worker.imports[1].payload.albumId, "original");
  worker.imports[1].reply({ ok: true, imported: true });
  await waitFor(() => worker.imports.length === 3);
  assert.equal(worker.imports[2].payload.albumId, "other");
  worker.imports[2].reply({ ok: true, imported: true });
  await waitFor(() => worker.jobs().filter((job) => job.status === "success").length === 4);
});

test("saving a 101st photo archives the oldest success before trimming the popup history", async () => {
  const existing = Array.from({ length: 100 }, (_, i) => ({
    id: `saved-${i}`, status: "success", updatedAt: i + 1, thumbnail: photoUrl(`old-${i}`)
  }));
  let finishArchive;
  let archived;
  const worker = startWorker(existing, "photos", { archive: (records) => {
    archived = records;
    return new Promise((resolve) => { finishArchive = resolve; });
  }, hasSaved: async (mediaKey) => archived?.some((record) => record.thumbnail === photoUrl(mediaKey.slice(2))) });
  const { jobId } = await worker.enqueue("newest");
  await waitFor(() => worker.imports.length === 1);
  worker.imports[0].reply({ ok: true, imported: true });
  await waitFor(() => Boolean(finishArchive));
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, "saved-0");
  assert.equal(archived[0].thumbnail, photoUrl("old-0"));
  assert.equal(worker.jobs().some((job) => job.id === "saved-0"), true);

  finishArchive();
  await waitFor(() => worker.jobs().find((job) => job.id === jobId)?.status === "success");
  assert.equal(worker.jobs().length, 100);
  assert.equal(worker.jobs().some((job) => job.id === "saved-0"), false);
  assert.equal((await worker.enqueue("old-0")).message, "已保存过");
});

const video = {
  kind: "video", pageUrl,
  srcUrl: "https://video.twimg.com/ext_tw_video/1900/pu/vid/1280x720/clip.mp4?tag=1",
  poster: "https://pbs.twimg.com/ext_tw_video_thumb/1900/pu/img/cover.jpg"
};

test("native progress belongs to the running attempt and never completes or rewrites a job", async () => {
  const worker = startWorker();
  await worker.savePhotos([video, { srcUrl: photoUrl("next"), pageUrl }]);
  await waitFor(() => worker.imports.length === 1);
  const { reply, payload } = worker.imports[0];
  assert.equal(payload.reportProgress, true);
  const before = worker.jobs();
  const { id: jobId, startedAt } = before[0];
  reply({ type: "progress", stage: "retrying", attempt: 1, delay: 1 });
  assert.equal(worker.progress().attempt, 1);
  reply({ type: "progress", stage: "downloading", completed: 29, total: 100, unit: "bytes", url: "unused" });
  assert.deepEqual(worker.progress(), { jobId, startedAt, stage: "downloading", completed: 29, total: 100, unit: "bytes" });
  reply({ type: "progress", stage: "downloading", completed: 100, total: 100, unit: "bytes" });
  reply({ type: "progress", stage: "merging" });
  assert.equal(worker.progress().stage, "merging");
  reply({ type: "progress", stage: "importing", sizeBytes: 100 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(worker.progress().stage, "importing");
  assert.equal(worker.progress().sizeBytes, 100);
  assert.equal(worker.jobs(), before);
  assert.equal(worker.notices.length, 0);
  assert.equal(worker.imports.length, 1);
  reply({ ok: true, imported: true, sizeBytes: 100 });
  await waitFor(() => worker.imports.length === 2);
  assert.equal(worker.jobs()[0].status, "success");
  assert.equal(worker.jobs()[0].autoRetries, 1);
  assert.equal(worker.jobs()[0].sizeBytes, 100);
  assert.equal(worker.progress(), undefined);
  worker.imports[1].reply({ type: "progress", stage: "downloading", unit: "bytes", completed: 2048 });
  assert.equal(worker.progress().jobId, worker.jobs()[1].id);
  worker.imports[1].interrupt();
  await waitFor(() => worker.jobs()[1].status === "uncertain");
  assert.equal(worker.progress(), undefined);
  assert.equal(worker.notices.length, 1);
});

test("right-clicking a video cover delegates to the clicked frame without also saving the image", async () => {
  const worker = startWorker();
  const messages = [];
  worker.tabs.sendMessage = async (_, message, target) => {
    messages.push({ message, target });
    return messages.length === 1;
  };
  const info = { menuItemId: "save-social-original-photo", srcUrl: photoUrl("cover"), pageUrl, frameId: 5 };
  const tab = { id: origin.tabId, url: pageUrl };
  worker.contextClick(info, tab);
  worker.contextClick({ ...info, srcUrl: photoUrl("real-photo") }, tab);
  await waitFor(() => worker.imports.length === 1);
  assert.equal(messages[0].target.frameId, 5);
  assert.equal(messages[0].message.type, "X_SAVE_CONTEXT_VIDEO");
  assert.equal(messages[0].message.onlyIfVideo, true);
  assert.equal(worker.jobs().length, 1);
  assert.match(worker.imports[0].payload.url, /real-photo/);
  worker.imports[0].reply({ ok: true, imported: true });
});

test("a completed browser download returning an error page is not a successful video save", async () => {
  const worker = startWorker([], "download");
  await worker.savePhotos([video]);
  await waitFor(() => worker.downloads.has(1));
  worker.downloads.get(1).mime = "text/html";
  worker.completeDownload(1);
  await waitFor(() => worker.jobs()[0].status === "failed");
  assert.match(worker.jobs()[0].error, /有效视频/);
  assert.equal(worker.notices.length, 0);
});

test("a mixed batch keeps its order, skips duplicate clips, and remembers the video ID after deleting its URL", async () => {
  const worker = startWorker([], "download");
  const alternate = { ...video, srcUrl: video.srcUrl.replace("1280x720/clip.mp4", "320x180/small.mp4") };
  const result = await worker.savePhotos([{ srcUrl: photoUrl("before"), pageUrl }, video, alternate,
    { srcUrl: photoUrl("after"), pageUrl }]);
  assert.equal(result.results[2].duplicate, true);
  for (const [i, file] of ["before.jpg", "1900.mp4", "after.jpg"].entries()) {
    const id = i + 1;
    await waitFor(() => worker.downloads.has(id));
    const { config } = worker.downloads.get(id);
    assert.equal(config.filename, "X-Images/x-123-" + file);
    if (id === 2) assert.equal(config.url, video.srcUrl);
    worker.completeDownload(id);
  }
  await waitFor(() => worker.notices.length === 3);
  const saved = worker.jobs()[1];
  assert.equal(saved.kind, "video");
  assert.equal(saved.thumbnail, video.poster);
  assert.equal(saved.mediaKey, "video:x:1900");
  assert.equal(saved.url, undefined);
  assert.equal(worker.notices[1].message.result.kind, "video");
  const repeated = await worker.savePhotos([{ ...video, srcUrl: "https://video.twimg.com/ext_tw_video/1900/pu/pl/master.m3u8" }], true);
  assert.equal(repeated.results[0].message, "已保存过");
  assert.equal(worker.imports.length, 0);
});

test("video library-only bypasses the selected album and never loads an untrusted thumbnail", async () => {
  const worker = startWorker();
  await worker.savePhotos([{ ...video, poster: "https://example.test/cover.jpg" }], true);
  await waitFor(() => worker.imports.length === 1);
  const { payload, reply } = worker.imports[0];
  assert.equal(payload.kind, "video");
  assert.equal(payload.url, video.srcUrl);
  assert.equal(payload.albumId, "");
  assert.equal(worker.jobs()[0].thumbnail, "");
  reply({ ok: true, imported: true });
  await waitFor(() => worker.notices.length === 1);
  assert.equal(worker.options.albumId, "first");
  const archived = startWorker([], "photos", { hasSaved: async (key) => key === "video:x:1900" });
  assert.equal((await archived.savePhotos([video])).results[0].message, "已保存过");
});

test("download-only HLS uses the native merger, never Chrome's raw playlist download", async () => {
  const worker = startWorker([], "download");
  const srcUrl = "https://video.bsky.app/watch/did%3Aplc%3Aabc/baf123/playlist.m3u8";
  await worker.savePhotos([{ kind: "video", srcUrl, pageUrl: "https://bsky.app/profile/abc/post/123" }]);
  await waitFor(() => worker.imports.length === 1);
  const { payload, reply } = worker.imports[0];
  assert.equal(payload.action, "downloadVideo");
  assert.equal(payload.kind, "video");
  assert.equal(payload.filename, "bsky-123-baf123.mp4");
  assert.equal(payload.subdirectory, "X-Images");
  assert.equal(payload.url, srcUrl);
  reply({ type: "progress", stage: "downloading", unit: "segments", completed: 2, total: 5, downloadedBytes: 4096 });
  assert.equal(worker.progress().unit, "segments");
  assert.equal(worker.progress().completed, 2);
  assert.equal(worker.progress().downloadedBytes, 4096);
  assert.equal(worker.downloads.size, 0);
  reply({ ok: true, downloaded: true, imported: false, sizeBytes: 9391 });
  await waitFor(() => worker.notices.length === 1);
  assert.equal(worker.jobs()[0].status, "success");
  assert.equal(worker.jobs()[0].sizeBytes, 9391);
});

test("single video buttons preserve selected album and retry after a failed import", async () => {
  const worker = startWorker();
  const result = await worker.enqueuePhoto(video.srcUrl, pageUrl, origin, { video });
  await waitFor(() => worker.imports.length === 1);
  assert.equal(worker.imports[0].payload.albumId, "first");
  worker.imports[0].reply({ ok: false, error: "Video download failed: HTTP 403" });
  await waitFor(() => worker.jobs()[0].status === "failed");
  assert.match(worker.jobs()[0].error, /视频链接/);
  await worker.retry(result.jobId);
  await waitFor(() => worker.imports.length === 2);
  assert.equal(worker.imports[1].payload.url, video.srcUrl);
  worker.imports[1].reply({ ok: true, imported: true });
  await waitFor(() => worker.notices.length === 1);
});

test("Chrome retries one transfer with 1/2/4s delays, keeps the queue order and stops after three", async () => {
  const worker = startWorker([], "download");
  const { jobId } = await worker.enqueue("retry");
  await worker.enqueue("next");
  for (let attempt = 1; attempt <= 3; attempt++) {
    await waitFor(() => worker.jobs()[0].downloadId === attempt);
    worker.interruptDownload(attempt, "NETWORK_TIMEOUT");
    await waitFor(() => worker.waits.length === attempt);
    const { ms, fn } = worker.waits[attempt - 1];
    const expected = 1000 * 2 ** (attempt - 1);
    assert.ok(ms <= expected && ms >= expected - 150);
    assert.equal(worker.jobs()[0].id, jobId);
    assert.equal(worker.jobs()[0].autoRetries, attempt);
    assert.equal(worker.jobs()[1].status, "queued");
    assert.equal((await worker.enqueue("retry")).message, "已在队列中");
    assert.equal(worker.downloads.size, attempt);
    assert.equal(worker.notices.length, 0);
    fn();
  }
  await waitFor(() => worker.jobs()[0].downloadId === 4);
  worker.interruptDownload(4, "NETWORK_DISCONNECTED");
  await waitFor(() => worker.jobs()[1].downloadId === 5);
  assert.equal(worker.jobs()[0].status, "failed");
  assert.equal(worker.jobs()[0].retryAt, undefined);
  assert.equal(worker.waits.length, 3);
  assert.match(worker.downloads.get(5).config.url, /next/);
  await worker.retry(jobId, false);
  assert.equal(worker.jobs()[1].autoRetries, undefined);
  assert.equal(worker.jobs()[1].retries, 1);
});

test("a resumable interruption reuses the download and records the file size once", async () => {
  const worker = startWorker([], "download");
  await worker.savePhotos([video]);
  await waitFor(() => worker.jobs()[0].downloadId === 1);
  worker.interruptDownload(1, "NETWORK_FAILED", true);
  await waitFor(() => worker.waits.length === 1);
  worker.waits[0].fn();
  await waitFor(() => worker.resumed.length === 1);
  assert.deepEqual(worker.resumed, [1]);
  Object.assign(worker.downloads.get(1), { fileSize: 987654, bytesReceived: 1234, totalBytes: 1234 });
  worker.completeDownload(1);
  await waitFor(() => worker.notices.length);
  assert.equal(worker.jobs()[0].sizeBytes, 987654);
  assert.equal(worker.jobs()[0].autoRetries, 1);
  assert.equal(worker.notices.length, 1);
  assert.equal(worker.downloads.size, 1);
});

test("no automatic download on cancellation, permanent failures or manual resumption", async () => {
  const worker = startWorker([], "download");
  const reasons = ["USER_CANCELED", "FILE_NO_SPACE", "SERVER_FORBIDDEN", "SERVER_CERT_PROBLEM", "FILE_TOO_LARGE"];
  for (const [i, reason] of reasons.entries()) {
    await worker.enqueue(reason);
    await waitFor(() => worker.jobs()[i].downloadId === i + 1);
    worker.interruptDownload(i + 1, reason);
    await waitFor(() => worker.jobs()[i].status === (reason === "USER_CANCELED" ? "cancelled" : "failed"));
  }
  assert.equal(worker.waits.length, 0);
  await worker.enqueue("manual");
  const id = reasons.length + 1;
  await waitFor(() => worker.jobs().at(-1).downloadId === id);
  worker.interruptDownload(id, "NETWORK_SERVER_DOWN");
  await waitFor(() => worker.waits.length === 1);
  Object.assign(worker.downloads.get(id), { fileSize: -1, bytesReceived: 4242 });
  worker.completeDownload(id);
  worker.waits[0].fn();
  await waitFor(() => worker.notices.length);
  assert.equal(worker.downloads.size, id);
  assert.equal(worker.jobs().at(-1).sizeBytes, 4242);
});

test("the native helper owns transient retries, even when the final failure is curl 35", async () => {
  const worker = startWorker();
  await worker.savePhotos([video]);
  await waitFor(() => worker.imports.length === 1);
  const { reply } = worker.imports[0];
  for (let attempt = 1; attempt <= 3; attempt++) {
    reply({ type: "progress", stage: "retrying", attempt, delay: 2 ** (attempt - 1) });
    assert.equal(worker.progress().attempt, attempt);
  }
  reply({ ok: false, error: "Video download failed (curl exit 35)." });
  await waitFor(() => worker.jobs()[0].status === "failed");
  assert.equal(worker.jobs()[0].autoRetries, 3);
  assert.match(worker.jobs()[0].error, /安全连接/);
  assert.equal(worker.jobs()[0].sizeBytes, undefined);
  assert.equal(worker.imports.length, 1);
  assert.equal(worker.waits.length, 0);
});

test("only the popup can cancel a queued item and batch retry skips cancellations", async () => {
  const worker = startWorker();
  await worker.enqueue("first");
  const { jobId } = await worker.enqueue("queued");
  await waitFor(() => worker.imports.length === 1);
  const message = { type: "X_CANCEL_SAVE", jobId };
  worker.message(message, { url: pageUrl }, () => assert.fail("unexpected page response"));
  const response = await new Promise((resolve) =>
    worker.message(message, { url: "chrome-extension://test/src/popup.html" }, resolve));
  assert.equal(response.ok, true);
  assert.equal(worker.jobs()[1].status, "cancelled");
  worker.imports[0].reply({ ok: true, imported: true, sizeBytes: 80 });
  await waitFor(() => worker.jobs()[0].status === "success");
  assert.equal((await worker.retryFailed()).retriedCount, 0);
  assert.equal(worker.imports.length, 1);
  await worker.retry(jobId);
  await waitFor(() => worker.imports.length === 2);
  assert.match(worker.imports[1].payload.url, /queued/);
  worker.imports[1].reply({ ok: true, imported: true, sizeBytes: 12345 });
  await waitFor(() => worker.jobs()[1].status === "success");
  assert.equal(worker.jobs()[1].sizeBytes, 12345);
});

test("cancel on native retry sends one control frame and waits for confirmation before advancing", async () => {
  const worker = startWorker();
  await worker.savePhotos([video, { srcUrl: photoUrl("next"), pageUrl }]);
  await waitFor(() => worker.imports.length === 1);
  const { payload, reply } = worker.imports[0];
  const { id } = worker.jobs()[0];
  assert.equal(payload.allowCancel, true);
  reply({ type: "progress", stage: "retrying", attempt: 1, unit: "segments", completed: 3, total: 8,
    downloadedBytes: 2131, estimatedTotalBytes: 8192, cancellable: true });
  assert.equal(worker.progress().estimatedTotalBytes, 8192);
  assert.equal(worker.progress().cancellable, true);
  await Promise.all([worker.cancel(id), worker.cancel(id)]);
  assert.equal(worker.imports.length, 2);
  assert.equal(worker.imports[1].payload.action, "cancel");
  assert.equal(worker.jobs()[0].status, "saving");
  assert.equal(worker.jobs()[0].cancelRequested, true);
  reply({ ok: false, cancelled: true });
  await waitFor(() => worker.imports.length === 3);
  assert.equal(worker.jobs()[0].status, "cancelled");
  assert.equal(worker.jobs()[0].cancelRequested, undefined);
  assert.equal(worker.progress(), undefined);
  assert.equal(worker.notices.length, 0);
  assert.match(worker.imports[2].payload.url, /next/);
  assert.ok((await worker.savePhotos([video])).results[0].jobId);
});

test("native cancellation respects import, completion and unknown outcomes", async () => {
  for (const outcome of ["importing", "success", "disconnect"]) {
    const worker = startWorker();
    const { jobId } = await worker.enqueue(outcome);
    await waitFor(() => worker.imports.length === 1);
    const { reply, interrupt } = worker.imports[0];
    reply({ type: "progress", stage: "downloading", completed: 60, total: 250, unit: "bytes", cancellable: true });
    reply({ type: "progress", stage: "retrying", attempt: 1, cancellable: true });
    assert.equal(worker.progress().totalBytes, 250);
    assert.equal(worker.progress().downloadedBytes, undefined);
    if (outcome === "importing") {
      reply({ type: "progress", stage: "importing", sizeBytes: 250 });
      await assert.rejects(worker.cancel(jobId), /无法取消/);
      assert.equal(worker.imports.length, 1);
    } else {
      await worker.cancel(jobId);
    }
    if (outcome === "disconnect") interrupt();
    else reply({ ok: true, imported: true, sizeBytes: 250 });
    await waitFor(() => worker.jobs()[0].status !== "saving");
    assert.equal(worker.jobs()[0].status, outcome === "disconnect" ? "uncertain" : "success");
    assert.equal(worker.jobs()[0].cancelRequested, undefined);
    assert.equal(worker.notices.length, outcome === "disconnect" ? 0 : 1);
  }
});

test("cancel before Chrome returns the ID stops just that transfer and advances the queue", async () => {
  const worker = startWorker([], "download");
  let release;
  const start = worker.downloadApi.download;
  worker.downloadApi.download = async (options) => {
    worker.downloadApi.download = start;
    await new Promise((resolve) => { release = resolve; });
    return start(options);
  };
  const { jobId } = await worker.enqueue("stop");
  await worker.enqueue("continue");
  await waitFor(() => release);
  await worker.cancel(jobId);
  release();
  await waitFor(() => worker.downloads.size === 2);
  assert.equal(worker.jobs()[0].status, "cancelled");
  assert.equal(worker.downloads.get(1).error, "USER_CANCELED");
  assert.equal(worker.downloads.get(2).state, "in_progress");
  assert.equal(worker.notices.length, 0);
  worker.completeDownload(2);
  await waitFor(() => worker.notices.length === 1);
  await assert.rejects(worker.cancel(worker.jobs()[1].id), /已结束/);
});

test("cancel interrupts Chrome retry backoff without launching another attempt", async () => {
  for (const canResume of [true, false]) {
    const worker = startWorker([], "download");
    const { jobId } = await worker.enqueue("backoff");
    await waitFor(() => worker.jobs()[0].downloadId === 1);
    worker.interruptDownload(1, "NETWORK_FAILED", canResume);
    await waitFor(() => worker.waits.length === 1);
    await worker.cancel(jobId);
    await waitFor(() => worker.jobs()[0].status === "cancelled");
    worker.waits[0].fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(worker.downloads.size, 1);
    assert.equal(worker.resumed.length, 0);
    assert.equal(worker.jobs()[0].retryAt, undefined);
    assert.equal(worker.notices.length, 0);
  }
});

test("a Chrome file completed during cancellation wins, including its real image size", async () => {
  const worker = startWorker([], "download");
  const { jobId } = await worker.enqueue("race");
  await waitFor(() => worker.jobs()[0].downloadId === 1);
  worker.downloadApi.cancel = async (id) => {
    worker.downloads.get(id).fileSize = 8401;
    worker.completeDownload(id);
  };
  await worker.cancel(jobId);
  await waitFor(() => worker.jobs()[0].status === "success");
  assert.equal(worker.jobs()[0].sizeBytes, 8401);
  assert.equal(worker.notices.length, 1);
});

test("legacy size lookup checks the saved download then the original, never the thumbnail or video cover", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: url.href, init });
    return new Response(null, { headers: { "content-type": "image/jpeg", "content-length": "8192" } });
  };
  const photo = { status: "success", thumbnail: photoUrl("legacy"), pageUrl, updatedAt: 42 };
  const worker = startWorker([
    { ...photo, id: "source" }, { ...photo, id: "local", downloadId: 1 },
    { ...photo, id: "video", kind: "video" }
  ], "photos", { fetch });
  worker.downloads.set(1, { state: "complete", url: photoUrl("legacy").replace("small", "orig"), fileSize: 1234 });
  assert.equal((await worker.lookupSize("local")).sizeBytes, 1234);
  await assert.rejects(worker.lookupSize("video"), /无法查询/);
  assert.equal(calls.length, 0);
  assert.equal((await worker.lookupSize("source")).sizeBytes, 8192);
  assert.equal((await worker.lookupSize("source")).sizeBytes, 8192);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, photoUrl("legacy").replace("small", "orig"));
  assert.equal(init.method, "HEAD");
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.equal(worker.jobs()[0].sizeFromSource, true);
  assert.equal(worker.jobs()[0].updatedAt, 42);
  assert.equal(worker.jobs()[1].sizeFromSource, undefined);
});

test("missing, expired or non-image HEAD responses never fill a legacy size", async () => {
  for (const response of [
    new Response(null, { status: 403 }),
    new Response(null, { headers: { "content-type": "image/jpeg" } }),
    new Response(null, { headers: { "content-type": "text/html", "content-length": "200" } })
  ]) {
    const worker = startWorker([{ id: "old", status: "success", thumbnail: photoUrl("legacy") }],
      "photos", { fetch: async () => response });
    await assert.rejects(worker.lookupSize("old"), /无法查询/);
    assert.equal(worker.jobs()[0].sizeBytes, undefined);
  }
});
