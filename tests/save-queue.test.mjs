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

function startWorker(stored = [], mode = "photos", { archive = async () => {}, hasSaved = async () => false } = {}) {
  let jobs = structuredClone(stored);
  let alarm;
  const imports = [];
  const notices = [];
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
      onChanged: changed,
      onErased: event()
    },
    runtime: {
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      connectNative: () => {
        const port = {
          onMessage: event(),
          onDisconnect: event(),
          disconnect: () => {},
          postMessage: (payload) => {
            imports.push({ payload, reply: (result) => port.onMessage.emit(result) });
          }
        };
        return port;
      }
    },
    storage: {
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
  const api = runInNewContext([urlUtils, queue, background, "({ enqueuePhoto, retryPhoto, retryFailedPhotos })"].join("\n"), {
    chrome,
    importScripts: () => {},
    CutGalleryStore: { archive, hasSaved },
    crypto: { randomUUID },
    URL,
    console,
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout
  });
  return {
    jobs: () => jobs,
    storage: chrome.storage,
    enqueue: (id) => api.enqueuePhoto(photoUrl(id), pageUrl, origin),
    enqueuePhoto: api.enqueuePhoto,
    savePhotos: (photos, libraryOnly = false) => new Promise((resolve) => {
      const sender = { tab: { id: origin.tabId }, documentId: origin.documentId, url: origin.documentUrl };
      chrome.runtime.onMessage.emit({ type: "X_SAVE_PHOTOS", photos, libraryOnly }, sender, resolve);
    }),
    retry: api.retryPhoto,
    retryFailed: api.retryFailedPhotos,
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
