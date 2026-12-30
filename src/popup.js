(function initPopup() {
  "use strict";

  const DEFAULT_OPTIONS = {
    mode: "photos",
    albumId: "",
    albumName: "",
    keepFileAfterPhotosImport: false,
    subdirectory: "X Images",
    optionsSchemaVersion: 5
  };

  const saveButton = document.getElementById("save");
  const saveIcon = document.getElementById("saveIcon");
  const saveLabel = document.getElementById("saveLabel");
  const modeSelect = document.getElementById("mode");
  const albumRow = document.getElementById("albumRow");
  const albumSelect = document.getElementById("albumSelect");
  const refreshAlbumsButton = document.getElementById("refreshAlbums");
  const albumHint = document.getElementById("albumHint");
  const keepFileCheckbox = document.getElementById("keepFile");
  const keepFileRow = document.getElementById("keepFileRow");
  const status = document.getElementById("status");
  const settings = document.getElementById("settings");
  const history = document.getElementById("history");
  const historySummary = document.getElementById("historySummary");
  const retryFailedButton = document.getElementById("retryFailed");
  const emptyHistory = document.getElementById("emptyHistory");
  const queueKey = "cutJobs";
  const { formatBytes } = XPhotoSaverUrlUtils;
  const statusLabels = {
    queued: "排队中",
    saving: "保存中",
    success: "成功",
    cancelled: "已取消",
    failed: "失败",
    uncertain: "待确认"
  };
  const platformLabels = { x: "X", threads: "Threads", instagram: "Instagram", bsky: "Bluesky" };
  const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
  let jobs = [];
  let loadedJobs = false;
  let currentOptions = DEFAULT_OPTIONS;
  let restoredAlbumId = "";
  let restoredAlbumName = "";
  let albumsLoaded = false;
  let loadingAlbums = false;
  let saveFeedbackTimer = 0;
  let nativeProgress;
  let progressView;
  let downloadTimer;

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[queueKey]) {
      loadedJobs = true;
      jobs = changes[queueKey].newValue || [];
      renderHistory();
    }
    if (area === "sync") {
      updateHistoryOptions();
    }
    if (area === "session" && changes.cutProgress) {
      nativeProgress = changes.cutProgress.newValue || null;
      showNativeProgress();
    }
  });
  restoreOptions();
  chrome.storage.session.get("cutProgress").then(({ cutProgress }) => {
    // A newer progress event may already have arrived while opening the popup.
    if (nativeProgress === undefined) {
      nativeProgress = cutProgress || null;
      showNativeProgress();
    }
  }).catch(console.error);
  chrome.storage.local.get({ [queueKey]: [] }).then((stored) => {
    if (!loadedJobs) {
      jobs = stored[queueKey];
      renderHistory();
    }
  }).catch((error) => setStatus(`无法读取 Cut 记录：${error.message}`, true));

  saveButton.addEventListener("click", saveFromActiveTab);
  retryFailedButton.addEventListener("click", retryAllFailures);
  modeSelect.addEventListener("change", handleModeChange);
  albumSelect.addEventListener("change", persistOptions);
  refreshAlbumsButton.addEventListener("click", loadAlbums);
  settings.addEventListener("toggle", () => {
    if (settings.open && modeSelect.value === "photos" && !albumsLoaded) {
      loadAlbums();
    }
  });
  keepFileCheckbox.addEventListener("change", persistOptions);

  function restoreOptions() {
    chrome.storage.sync.get(DEFAULT_OPTIONS, (items) => {
      currentOptions = items;
      modeSelect.value = items.mode || DEFAULT_OPTIONS.mode;
      restoredAlbumId = typeof items.albumId === "string" ? items.albumId : "";
      restoredAlbumName = typeof items.albumName === "string" ? items.albumName : "";
      keepFileCheckbox.checked = Boolean(items.keepFileAfterPhotosImport);
      updateModeFields();
      renderHistory();
      if (settings.open && modeSelect.value === "photos" && !albumsLoaded) {
        loadAlbums();
      }
    });
  }

  function handleModeChange() {
    updateModeFields();
    persistOptions();
    if (modeSelect.value === "photos" && !albumsLoaded) {
      loadAlbums();
    }
  }

  function updateModeFields() {
    const photosMode = modeSelect.value === "photos";
    albumRow.hidden = !photosMode;
    keepFileRow.hidden = !photosMode;
    albumSelect.disabled = !photosMode || !albumsLoaded || loadingAlbums;
    refreshAlbumsButton.disabled = !photosMode || loadingAlbums;
  }

  function persistOptions() {
    const selectedAlbum = albumSelect.options[albumSelect.selectedIndex];
    const albumId = albumsLoaded ? albumSelect.value : restoredAlbumId;
    const albumName = albumsLoaded ?
      (albumId && selectedAlbum ? selectedAlbum.dataset.albumName || selectedAlbum.textContent : "") :
      restoredAlbumName;
    chrome.storage.sync.set({
      mode: modeSelect.value,
      albumId,
      albumName,
      keepFileAfterPhotosImport: keepFileCheckbox.checked,
      optionsSchemaVersion: DEFAULT_OPTIONS.optionsSchemaVersion
    });
    restoredAlbumId = albumId;
    restoredAlbumName = albumName;
  }

  async function loadAlbums() {
    if (loadingAlbums) return;
    loadingAlbums = true;
    albumSelect.disabled = true;
    refreshAlbumsButton.disabled = true;
    albumHint.textContent = "正在读取 Photos 相册…";

    try {
      const response = await sendRuntimeMessage({ type: "X_LIST_PHOTOS_ALBUMS" });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || "无法读取 Photos 相册。");
      }

      const albums = Array.isArray(response.albums) ? response.albums : [];
      replaceAlbumOptions(albums);
      albumsLoaded = true;
      albumHint.textContent = albums.length ? `已读取 ${albums.length} 个普通相册。` : "没有找到普通相册。";
      if (!restoredAlbumId && albumSelect.value) {
        persistOptions();
      }
    } catch (error) {
      albumsLoaded = false;
      albumHint.textContent = `读取失败：${error.message}`;
    } finally {
      loadingAlbums = false;
      updateModeFields();
    }
  }

  function replaceAlbumOptions(albums) {
    albumSelect.replaceChildren();
    albumSelect.appendChild(createAlbumOption("", "Photos 图库（不指定相册）"));

    for (const album of albums) {
      if (!album || typeof album.id !== "string" || typeof album.name !== "string") {
        continue;
      }
      albumSelect.appendChild(createAlbumOption(album.id, album.name));
    }

    const restoredById = albums.find((album) => album.id === restoredAlbumId);
    const restoredByName = !restoredAlbumId && restoredAlbumName ?
      albums.find((album) => album.name === restoredAlbumName) :
      null;
    if (restoredAlbumId && !restoredById) {
      const missing = createAlbumOption(restoredAlbumId, restoredAlbumName || "原相册");
      missing.textContent += "（已不可用）";
      missing.disabled = true;
      albumSelect.appendChild(missing);
    }
    albumSelect.value = restoredById?.id || restoredByName?.id || restoredAlbumId;
  }

  function createAlbumOption(id, name) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = name;
    option.dataset.albumName = id ? name : "";
    return option;
  }

  async function saveFromActiveTab() {
    const preparedAudio = CutShutterSound.prepare();
    window.clearTimeout(saveFeedbackTimer);
    setStatus("");
    setSaveFeedback("正在加入队列…");
    saveButton.disabled = true;

    try {
      const [tab] = await queryActiveTab();
      if (!tab || !tab.id) {
        throw new Error("找不到当前标签页。");
      }

      const response = await sendTabMessage(tab.id, { type: "X_GET_AND_SAVE" });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || "没有找到当前图片或视频。");
      }

      setSaveFeedback(response.duplicate ? response.message : "已加入队列", true);
      saveFeedbackTimer = window.setTimeout(setSaveFeedback, 1200);
      if (!response.duplicate) {
        CutShutterSound.play(preparedAudio).catch(() => {});
      }
    } catch (error) {
      setSaveFeedback();
      setStatus(error.message, true);
    } finally {
      saveButton.disabled = false;
    }
  }

  function setSaveFeedback(label = "保存当前图片或视频", queued = false) {
    saveButton.classList.toggle("is-queued", queued);
    saveIcon.textContent = queued ? "✓" : "↓";
    saveLabel.textContent = label;
  }

  function updateHistoryOptions() {
    chrome.storage.sync.get(DEFAULT_OPTIONS, (items) => {
      if (!chrome.runtime.lastError) {
        currentOptions = items;
        renderHistory();
      }
    });
  }

  function renderHistory() {
    window.clearTimeout(downloadTimer);
    progressView = null;
    const pending = jobs.filter((job) => job.status === "queued" || job.status === "saving").length;
    const issues = jobs.filter((job) => job.status === "failed" || job.status === "uncertain").length;
    const summary = [];
    if (pending) summary.push(`${pending} 项待保存`);
    if (issues) summary.push(`${issues} 项待处理`);
    const saved = jobs.filter((job) => job.status === "success");
    const measured = saved.filter((job) => job.sizeBytes > 0);
    if (measured.length) {
      const bytes = measured.reduce((sum, job) => sum + job.sizeBytes, 0);
      summary.push(`已保存 ${formatBytes(bytes)}${measured.length < saved.length ? "（部分）" : ""}`);
    }
    historySummary.textContent = summary.join(" · ");
    historySummary.title = measured.length ?
      `最近 ${saved.length} 条成功记录中，${measured.length} 条有大小数据。未计入归档和下载中的文件。` : "";
    retryFailedButton.hidden = !jobs.some((job) => job.status === "failed");
    emptyHistory.hidden = jobs.length > 0;
    const sorted = [...jobs].sort((a, b) => Number(b.status === "saving") - Number(a.status === "saving") ||
      b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    history.replaceChildren(...sorted.map(createHistoryRow));
  }

  async function retryAllFailures() {
    retryFailedButton.disabled = true;
    setStatus("");
    try {
      const result = await sendRuntimeMessage({ type: "X_RETRY_FAILED_PHOTOS" });
      if (!result?.ok) {
        throw new Error(result?.error || "未能重新加入队列。");
      }

      const messages = [];
      if (result.retriedCount) messages.push(`已将 ${result.retriedCount} 项重新加入队列`);
      if (result.skippedCount) messages.push(`${result.skippedCount} 项已有保存记录或任务，已跳过`);
      setStatus(messages.length ? `${messages.join("，")}。` : "没有可重试的失败记录。");
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      retryFailedButton.disabled = false;
    }
  }

  function createHistoryRow(job) {
    const row = document.createElement("li");
    row.className = "history-row";

    const preview = document.createElement("div");
    preview.className = job.kind === "video" ? "preview is-video" : "preview";
    preview.setAttribute("aria-hidden", "true");
    preview.textContent = platformLabels[job.platform] || "";
    if (job.thumbnail) {
      const image = document.createElement("img");
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = job.thumbnail;
      preview.appendChild(image);
    }

    const info = document.createElement("div");
    const heading = document.createElement("div");
    heading.className = "history-title";
    const filename = document.createElement(job.pageUrl ? "a" : "span");
    filename.className = "history-filename";
    filename.textContent = job.filename;
    filename.title = job.pageUrl ? `打开原帖 · ${job.filename}` : job.filename;
    if (job.pageUrl) {
      filename.href = job.pageUrl;
      filename.target = "_blank";
      filename.rel = "noopener noreferrer";
    }
    const state = document.createElement("span");
    state.className = "history-state";
    state.dataset.state = job.status;
    state.textContent = job.cancelRequested ? "取消中…" : statusLabels[job.status];
    heading.append(filename, state);
    let cancel;
    if (job.status === "queued" || job.status === "saving") {
      cancel = makeCancelButton(job);
      heading.appendChild(cancel);
    }

    const meta = document.createElement("div");
    meta.className = "history-meta";
    const destination = job.destination.mode === "photos" ?
      job.destination.albumName || "Photos 图库" :
      `下载目录 / ${job.destination.subdirectory}`;
    const details = [platformLabels[job.platform], timeFormat.format(job.createdAt), destination];
    if (job.retries) details.push(`手动重试 ${job.retries} 次`);
    if (job.autoRetries && job.status !== "saving") {
      details.push(job.hls ? "已自动重试" : `自动重试 ${job.autoRetries} 次`);
    }
    const description = document.createElement("span");
    description.className = "history-details";
    description.textContent = details.join(" · ");
    meta.appendChild(description);
    if (job.sizeBytes > 0) {
      const size = document.createElement("span");
      size.className = "history-size";
      size.textContent = (job.sizeFromSource ? "原图 " : "") + formatBytes(job.sizeBytes);
      size.title = `${job.sizeBytes.toLocaleString()} 字节`;
      meta.appendChild(size);
    } else if (job.status === "success" && job.kind !== "video" && job.thumbnail) {
      meta.appendChild(makeSizeButton(job));
    }
    info.append(heading, meta);

    if (job.status === "saving") {
      const bar = document.createElement("progress");
      bar.className = "history-progress";
      bar.setAttribute("aria-label", "保存进度");
      const transfer = document.createElement("div");
      transfer.className = "history-transfer";
      const size = document.createElement("span");
      size.className = "history-size";
      transfer.append(bar, size);
      info.appendChild(transfer);
      progressView = { job, state, bar, size, cancel };
      if (job.retryAt) {
        updateProgress(progressView, { stage: "retrying", attempt: job.autoRetries });
        if (Number.isInteger(job.downloadId)) pollDownload(progressView);
      } else if (Number.isInteger(job.downloadId)) {
        pollDownload(progressView);
      } else {
        // Native cancellation needs a cooperating helper on this exact port.
        cancel.hidden = Boolean(job.cancelRequested || job.destination.mode === "photos" || job.hls || job.audioUrl);
        showNativeProgress();
      }
    }

    if (job.error) {
      const error = document.createElement("p");
      error.className = "history-error";
      error.textContent = job.error;
      info.appendChild(error);
    }

    if (["failed", "uncertain", "cancelled"].includes(job.status)) {
      const actions = document.createElement("div");
      actions.className = "history-actions";
      actions.appendChild(makeRetryButton(job, false));
      const differentDestination = currentOptions.mode !== job.destination.mode ||
        (job.destination.mode === "photos" && currentOptions.albumId !== job.destination.albumId) ||
        (job.destination.mode === "download" && currentOptions.subdirectory &&
          currentOptions.subdirectory !== job.destination.subdirectory);
      if (differentDestination) {
        actions.appendChild(makeRetryButton(job, true));
      }
      info.appendChild(actions);
    }

    row.append(preview, info);
    return row;
  }

  function showNativeProgress() {
    const job = progressView?.job;
    if (!job || !nativeProgress || nativeProgress.jobId !== job.id || nativeProgress.startedAt !== job.startedAt) return;
    progressView.cancel.hidden = job.cancelRequested || !nativeProgress.cancellable;
    updateProgress(progressView, nativeProgress);
  }

  // Read byte counts only while this popup is showing a Chrome download.
  async function pollDownload(view) {
    try {
      const [item] = await chrome.downloads.search({ id: view.job.downloadId });
      if (view === progressView && view.job.retryAt && item) {
        updateProgress(view, { stage: "retrying", attempt: view.job.autoRetries, totalBytes: item.totalBytes,
          downloadedBytes: item.canResume ? item.bytesReceived : undefined });
        return;
      }
      if (view !== progressView || !item || item.state !== "in_progress") return;
      updateProgress(view, {
        stage: item.paused ? "paused" : "downloading", unit: "bytes",
        completed: item.bytesReceived, total: item.totalBytes
      });
    } catch {
      // A failed sample must not change the queue's authoritative save status.
    }
    if (view === progressView) downloadTimer = window.setTimeout(() => pollDownload(view), 400);
  }

  function updateProgress({ job, bar, state, size }, progress) {
    const { stage, completed, total, unit, attempt, downloadedBytes, totalBytes, estimatedTotalBytes, sizeBytes } = progress;
    const label = stage === "retrying" ? `自动重试 ${attempt}/3` :
      { downloading: "下载中", paused: "已暂停", merging: "合并中", importing: "导入中" }[stage];
    const measured = ["downloading", "paused", "retrying"].includes(stage) && Number.isFinite(completed) && completed >= 0;
    let text = label;
    let detail = "";
    let amount = "";
    if (measured && Number.isFinite(total) && total > 0 && completed <= total) {
      const percent = Math.floor(completed * 100 / total);
      bar.max = total;
      bar.value = completed;
      if (stage !== "retrying") text += ` ${percent}%`;
      if (unit === "segments") detail = `${completed} / ${total} 个分段`;
      else amount = `${formatBytes(completed)} / ${formatBytes(total)}`;
    } else {
      bar.removeAttribute("value");
      if (measured && completed && unit === "bytes") amount = `已下载 ${formatBytes(completed)}`;
    }
    if (totalBytes > 0 && !Number.isSafeInteger(downloadedBytes)) {
      amount = `共 ${formatBytes(totalBytes)}`;
    } else if (Number.isSafeInteger(downloadedBytes)) {
      const bytes = formatBytes(downloadedBytes);
      if (totalBytes > 0 && totalBytes >= downloadedBytes) {
        amount = `${bytes} / ${formatBytes(totalBytes)}`;
      } else if (estimatedTotalBytes > downloadedBytes) {
        amount = `${bytes} / 约 ${formatBytes(estimatedTotalBytes)}`;
      } else if (downloadedBytes > 0) {
        amount = `已下载 ${bytes}`;
      }
    }
    if (sizeBytes > 0) amount = formatBytes(sizeBytes);
    if (job.cancelRequested && stage !== "importing") text = "取消中…";
    size.textContent = amount;
    detail = [detail, amount].filter(Boolean).join(" · ");
    state.textContent = text;
    bar.title = detail || text;
    bar.setAttribute("aria-label", label);
    bar.setAttribute("aria-valuetext", detail ? text + "，" + detail : text);
  }

  function makeCancelButton(job) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "history-cancel";
    button.textContent = "取消";
    button.title = `取消保存 ${job.filename}`;
    button.hidden = Boolean(job.cancelRequested);
    button.addEventListener("click", async () => {
      button.disabled = true;
      setStatus("");
      try {
        const result = await sendRuntimeMessage({ type: "X_CANCEL_SAVE", jobId: job.id });
        if (!result?.ok) throw new Error(result?.error || "无法取消保存。");
      } catch (error) {
        setStatus(error.message, true);
        button.disabled = false;
      }
    });
    return button;
  }

  function makeSizeButton(job) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lookup-size";
    button.textContent = "查大小";
    button.title = "旧记录未保存大小，点击查询原图大小";
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = "查询中…";
      setStatus("");
      try {
        const result = await sendRuntimeMessage({ type: "X_LOOKUP_PHOTO_SIZE", jobId: job.id });
        if (!result?.ok) throw new Error(result?.error || "无法读取原图大小。");
      } catch (error) {
        setStatus(error.message, true);
        button.textContent = "查大小";
        button.disabled = false;
      }
    });
    return button;
  }

  function makeRetryButton(job, useCurrentDestination) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary retry";
    button.textContent = useCurrentDestination ? "按当前设置重试" :
      job.status === "uncertain" ? "确认后重试" : job.status === "cancelled" ? "重新保存" : "重试";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const response = await sendRuntimeMessage({ type: "X_RETRY_PHOTO", jobId: job.id, useCurrentDestination });
        if (!response?.ok) {
          throw new Error(response?.error || "未能重新加入队列。");
        }
        setStatus("已重新加入队列。");
      } catch (error) {
        setStatus(error.message, true);
        button.disabled = false;
      }
    });
    return button;
  }

  function queryActiveTab() {
    return new Promise((resolve) => {
      chrome.tabs.query({ active: true, currentWindow: true }, resolve);
    });
  }

  function sendTabMessage(tabId, message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error("请先打开 X、Threads、Instagram 或 Bluesky 帖子。"));
          return;
        }
        resolve(response);
      });
    });
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }
        resolve(response);
      });
    });
  }

  function setStatus(message, isError) {
    status.textContent = message;
    status.classList.toggle("is-error", Boolean(isError));
  }
})();
