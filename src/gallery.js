(() => {
  "use strict";

  const queueKey = "cutJobs";
  const pageSize = 48;
  const platformNames = { x: "X", threads: "Threads", instagram: "Instagram", bsky: "Bluesky" };
  const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "full" });
  const monthFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" });
  const dayFormat = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
  const yearDayFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });
  const weekdayFormat = new Intl.DateTimeFormat("zh-CN", { weekday: "long" });
  const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const byId = (id) => document.getElementById(id);
  const dateFilter = byId("date");
  const sources = document.querySelector(".sources");
  const gallery = byId("gallery");
  const more = byId("more");
  const dialog = byId("preview");
  const previewStage = byId("previewStage");
  const previewMedia = byId("previewMedia");
  const previewAtmosphere = byId("previewAtmosphere");
  const previewPhoto = byId("togglePreviewControls");
  const previous = byId("prev");
  const next = byId("next");
  let records = [];
  let matching = [];
  let limit = pageSize;
  let activePhotoId;
  let renderedPhotoId;
  let refreshId = 0;

  dateFilter.addEventListener("change", changeFilter);
  sources.addEventListener("change", changeFilter);
  byId("reset").addEventListener("click", () => {
    dateFilter.value = "";
    sources.querySelector('input[value=""]').checked = true;
    changeFilter();
  });
  more.addEventListener("click", () => {
    const oldLimit = limit;
    limit += pageSize;
    render();
    gallery.querySelectorAll(".tile button")[oldLimit]?.focus({ preventScroll: true });
  });
  previous.addEventListener("click", () => stepPreview(-1));
  next.addEventListener("click", () => stepPreview(1));
  byId("closePreview").addEventListener("click", () => dialog.close());
  previewStage.addEventListener("click", (event) => {
    if (event.target === previewStage) dialog.close();
  });
  previewPhoto.addEventListener("click", () => {
    setPreviewControls(dialog.classList.contains("is-immersive"));
  });
  previewAtmosphere.addEventListener("error", () => {
    previewAtmosphere.hidden = true;
  });
  dialog.addEventListener("close", () => {
    previewMedia.replaceChildren();
    previewAtmosphere.removeAttribute("src");
    previewAtmosphere.hidden = true;
    renderedPhotoId = undefined;
    setPreviewControls(true);
    const card = [...gallery.querySelectorAll(".tile button")].find((button) => button.dataset.id === activePhotoId);
    card?.focus({ preventScroll: true });
    activePhotoId = undefined;
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Tab") setPreviewControls(true);
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      stepPreview(event.key === "ArrowLeft" ? -1 : 1);
    }
  });
  for (const surface of dialog.querySelectorAll(".glass")) {
    surface.addEventListener("pointermove", (event) => {
      const rect = surface.getBoundingClientRect();
      surface.style.setProperty("--light-x", `${event.clientX - rect.left}px`);
      surface.style.setProperty("--light-y", `${event.clientY - rect.top}px`);
    });
    surface.addEventListener("pointerleave", () => {
      surface.style.removeProperty("--light-x");
      surface.style.removeProperty("--light-y");
    });
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[queueKey]) return;
    const { oldValue = [], newValue = [] } = changes[queueKey];
    const previous = oldValue.filter(isSaved);
    const current = newValue.filter(isSaved);
    if (previous.length !== current.length || current.some((record, i) =>
      record.id !== previous[i].id || record.sizeBytes !== previous[i].sizeBytes)) {
      void refresh();
    }
  });
  byId("result").textContent = "正在读取保存记录…";
  void refresh();

  function isSaved(job) {
    return job.status === "success";
  }

  function dateKey(timestamp) {
    const date = new Date(timestamp);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
  }

  async function refresh() {
    const request = ++refreshId;
    let recent = [];
    let archived = [];
    let message = "";
    try {
      // A record moves to IndexedDB before it leaves the recent list.
      const local = await chrome.storage.local.get({ [queueKey]: [] });
      recent = local[queueKey].filter(isSaved);
    } catch (_error) {
      message = "暂时无法读取近期保存记录，请刷新页面重试。";
    }
    try {
      archived = await CutGalleryStore.list();
    } catch (_error) {
      message = message ? "暂时无法读取保存记录，请刷新页面重试。" :
        "暂时无法读取较早的保存记录，请刷新页面重试。";
    }
    if (request !== refreshId) return;

    const notice = byId("notice");
    notice.textContent = message;
    notice.hidden = !message;

    const unique = new Map([...archived, ...recent].map((record) => [record.id, record]));
    records = [...unique.values()].map((record) => {
      const savedAt = record.updatedAt || record.createdAt;
      return { ...record, savedAt, day: dateKey(savedAt) };
    }).sort((a, b) => b.savedAt - a.savedAt);
    populateDates();
    render();
  }

  function populateDates() {
    const selected = dateFilter.value;
    const days = new Map(records.map((record) => [record.day, record.savedAt]));
    dateFilter.replaceChildren(new Option("全部日期", ""));
    let month = "";
    let group;
    for (const [day, savedAt] of days) {
      const currentMonth = day.slice(0, 7);
      if (month !== currentMonth) {
        month = currentMonth;
        group = document.createElement("optgroup");
        group.label = monthFormat.format(savedAt);
        group.append(new Option(`${group.label} · 全月`, month));
        dateFilter.append(group);
      }
      group.append(new Option(dayFormat.format(savedAt), day));
    }
    if ([...dateFilter.options].some((option) => option.value === selected)) {
      dateFilter.value = selected;
    }
  }

  function changeFilter() {
    limit = pageSize;
    render();
  }

  function render() {
    const source = sources.querySelector("input:checked").value;
    const date = dateFilter.value;
    matching = records.filter((record) => (!source || record.platform === source) && record.day.startsWith(date));
    const filtered = Boolean(source || date);
    byId("result").textContent = filtered ? `${matching.length} / ${records.length} 项` : `${records.length} 项`;
    byId("empty").hidden = matching.length > 0;
    byId("emptyTitle").textContent = filtered ? "没有符合条件的记录" : "图库还是空的";
    byId("emptyText").textContent = filtered ? "试试其他日期或来源。" : "用 Cut 保存的图片和视频会显示在这里。";
    byId("reset").hidden = !filtered;
    more.hidden = matching.length <= limit;

    const counts = new Map();
    for (const record of matching) {
      counts.set(record.day, (counts.get(record.day) || 0) + 1);
    }
    const fragment = document.createDocumentFragment();
    const currentYear = String(new Date().getFullYear());
    let day;
    let tiles;
    for (const record of matching.slice(0, limit)) {
      if (day !== record.day) {
        day = record.day;
        const section = element("section", "day");
        const header = element("header", "day-header");
        const headingFormat = day.slice(0, 4) === currentYear ? dayFormat : yearDayFormat;
        const subtitle = `${weekdayFormat.format(record.savedAt)} · ${counts.get(day)} 项`;
        header.append(element("h2", "", headingFormat.format(record.savedAt)), element("p", "", subtitle));
        tiles = element("div", "tiles");
        section.append(header, tiles);
        fragment.append(section);
      }
      tiles.append(createTile(record));
    }
    gallery.replaceChildren(fragment);
    if (dialog.open && !updatePreview()) dialog.close();
  }

  function element(tag, className = "", text = "") {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function createTile(record) {
    const card = element("article", "tile");
    const button = element("button");
    button.type = "button";
    button.dataset.id = record.id;
    button.setAttribute("aria-label", `预览${record.kind === "video" ? "视频封面" : "图片"} ${record.filename}`);
    button.addEventListener("click", () => {
      activePhotoId = record.id;
      if (updatePreview()) dialog.showModal();
    });

    const meta = element("div", "tile-meta");
    meta.append(element("span", "", platformNames[record.platform] || "未知来源"),
      element("span", "", timeFormat.format(record.savedAt)));
    button.append(createPhoto(record, true), meta);
    if (record.kind === "video") button.append(element("span", "video-label", "▶  视频"));
    card.append(button);
    return card;
  }

  function createPhoto(record, thumbnail) {
    const wrap = element("span", "photo");
    const showUnavailable = () => {
      wrap.classList.add("empty-photo");
      wrap.replaceChildren(element("span", "photo-message", record.kind === "video" ? "暂无视频封面" : "预览暂不可用"));
    };
    if (!record.thumbnail) {
      showUnavailable();
      return wrap;
    }

    const image = element("img");
    image.alt = thumbnail ? "" : record.filename;
    image.decoding = "async";
    image.loading = thumbnail ? "lazy" : "eager";
    if (!thumbnail) {
      image.addEventListener("load", () => {
        if (image.naturalWidth && image.naturalHeight) {
          image.style.setProperty("--photo-ratio", image.naturalWidth / image.naturalHeight);
          image.style.setProperty("--photo-width", `${image.naturalWidth * 2}px`);
        }
      });
    }
    const url = previewUrl(record.thumbnail);
    if (!url) {
      showUnavailable();
      return wrap;
    }
    let fallback;
    if (!thumbnail && record.kind !== "video" && record.platform === "x" && url.searchParams.get("name") !== "large") {
      fallback = url.href;
      url.searchParams.set("name", "large");
    } else if (!thumbnail && record.platform === "bsky") {
      fallback = url.href;
      url.pathname = url.pathname.replace("/img/feed_thumbnail/", "/img/feed_fullsize/");
    }
    image.addEventListener("error", () => {
      if (fallback) {
        image.src = fallback;
        fallback = undefined;
      } else {
        showUnavailable();
      }
    });
    image.src = url.href;
    wrap.append(image);
    return wrap;
  }

  function previewUrl(thumbnail) {
    try {
      const url = new URL(thumbnail);
      if (url.protocol === "https:") return url;
    } catch (_error) {
      // Unavailable or invalid thumbnails use the placeholder.
    }
    return null;
  }

  function setPreviewControls(visible) {
    dialog.classList.toggle("is-immersive", !visible);
    previewPhoto.setAttribute("aria-label", visible ? "隐藏预览控件" : "显示预览控件");
  }

  function updatePreview() {
    const index = matching.findIndex((record) => record.id === activePhotoId);
    if (index < 0) return false;
    const record = matching[index];
    const destination = record.destination?.mode === "photos" ?
      record.destination.albumName || "Photos 图库" : "下载目录";
    const size = Number.isSafeInteger(record.sizeBytes) && record.sizeBytes > 0 ?
      (record.sizeFromSource ? "原图 " : "") + XPhotoSaverUrlUtils.formatBytes(record.sizeBytes) : "";

    byId("previewDate").textContent = [
      platformNames[record.platform], record.kind === "video" ? "视频封面" : "",
      dateFormat.format(record.savedAt), timeFormat.format(record.savedAt), size, destination
    ].filter(Boolean).join(" · ");
    if (renderedPhotoId !== record.id) {
      previewMedia.replaceChildren(createPhoto(record, false));
      const atmosphereUrl = previewUrl(record.thumbnail);
      previewAtmosphere.hidden = !atmosphereUrl;
      if (atmosphereUrl) {
        previewAtmosphere.src = atmosphereUrl.href;
      } else {
        previewAtmosphere.removeAttribute("src");
      }
      renderedPhotoId = record.id;
    }
    byId("previewPosition").textContent = `${index + 1} / ${matching.length}`;

    const link = byId("previewSource");
    link.hidden = true;
    link.removeAttribute("href");
    if (record.pageUrl?.startsWith("https://")) {
      link.href = record.pageUrl;
      link.hidden = false;
    }
    previous.disabled = index === 0;
    next.disabled = index === matching.length - 1;
    return true;
  }

  function stepPreview(direction) {
    const index = matching.findIndex((record) => record.id === activePhotoId);
    const record = matching[index + direction];
    if (index >= 0 && record) {
      activePhotoId = record.id;
      updatePreview();
    }
  }
})();
