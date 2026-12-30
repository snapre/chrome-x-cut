(function initXPhotoSaver() {
  "use strict";

  const CONTROLS_ID = "x-photo-saver-controls";
  const GROUP_ID = "x-photo-saver-all-controls";
  const CONTROL_SELECTOR = `#${CONTROLS_ID}, #${GROUP_ID}`;
  const TOAST_ID = "x-photo-saver-toast";
  const SUCCESS_ID = "x-photo-saver-success";
  const PLATFORM = XPhotoSaverUrlUtils.getPlatformFromPageUrl(location.href);
  const IS_BSKY = location.hostname === "bsky.app";
  const photoGroups = IS_BSKY ? CutBskyPhotos : PLATFORM === "x" ? CutXPhotos : CutMetaPhotos;
  const VIDEO_SELECTOR = PLATFORM === "x" ?
    'video, [data-testid="videoPlayer"], [data-testid="videoComponent"], img[src*="_video_thumb/"], [style*="_video_thumb/"]' :
    IS_BSKY ? 'video, [style*="video.bsky.app/watch/"], img[src*="video.bsky.app/watch/"]' : 'video';
  const PHOTO_SELECTOR = IS_BSKY ?
    'img[src*="cdn.bsky.app/img/feed_"], [style*="cdn.bsky.app/img/feed_"]' :
    'img, source, [src], [srcset], [style*="pbs.twimg.com/media/"], [style*="cdninstagram.com"], [style*="fbcdn.net"]';
  const MEDIA_SELECTOR = VIDEO_SELECTOR + ", " + PHOTO_SELECTOR;
  const MEDIA_HIT_CONTAINER_SELECTOR = 'picture, figure, article, a[href*="/photo/"], a[href*="/post/"], a[href*="/p/"], a[href*="/reel/"], [data-testid="tweetPhoto"], [data-testid="swipe-to-dismiss"]';
  const MIN_IMAGE_AREA = IS_BSKY ? 100 * 100 : 180 * 180;
  const BUTTON_MARGIN = 10;
  const GROUP_GAP = 8;
  const HIDE_DELAY_MS = 100;
  const QUEUE_FEEDBACK_MS = 1200;
  const SUCCESS_MS = 2000;
  let activeCandidate = null;
  let activeGroup = null;
  let lastPointerPoint = null;
  let reservedRow = null;
  let hideTimer = 0;
  let refreshTimer = 0;
  let postTimer = 0;
  const postControls = new Map();
  const feedbackTimers = new WeakMap();
  const collecting = new WeakSet();
  let successTimer = 0;
  let successCount = 0;
  let successHasVideo = false;
  let contextVideo;

  function scheduleMediaRefresh() {
    scheduleRefresh();
    if (!postTimer) postTimer = window.setTimeout(refreshPostControls, 120);
  }
  if (typeof CutVideos !== "undefined") CutVideos.onUpdate(scheduleMediaRefresh);
  const observer = new MutationObserver(scheduleMediaRefresh);
  observer.observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["src", "srcset", "poster", "href", "data-testid"]
  });
  refreshPostControls();
  window.addEventListener("popstate", scheduleRefresh, { passive: true });
  window.addEventListener("resize", scheduleRefresh, { passive: true });
  window.addEventListener("scroll", scheduleRefresh, true);
  document.addEventListener("pointermove", handlePointerMove, true);
  document.addEventListener("pointerover", handlePointerMove, true);
  document.addEventListener("pointerout", handlePointerOut, true);
  document.addEventListener("keydown", handleKeydown, true);
  document.addEventListener("loadedmetadata", scheduleMediaRefresh, true);
  document.addEventListener("contextmenu", (event) => {
    contextVideo = getCandidateAtPoint(event.clientX, event.clientY);
    if (contextVideo?.kind !== "video") contextVideo = null;
  }, true);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) {
      return undefined;
    }

    if (message.type === "X_SAVE_CONTEXT_VIDEO") {
      if (!contextVideo && message.onlyIfVideo) {
        sendResponse(false);
        return false;
      }
      saveCandidate(contextVideo, CutShutterSound.prepare()).then(() => sendResponse(true));
      contextVideo = null;
      return true;
    }
    if (message.type === "X_GET_AND_SAVE") {
      saveCurrentPhoto().then(sendResponse);
      return true;
    }
    if (IS_BSKY && message.type === "X_GET_PHOTO_PAGE") {
      const candidate = collectMediaCandidates().find((item) => item.src === message.srcUrl && item.visible);
      sendResponse(candidate ? getCandidatePageUrl(candidate) : location.href);
      return false;
    }

    if (message.documentUrl && message.documentUrl !== location.href) {
      return undefined;
    }
    if (message.type === "X_SAVE_RESULT" && message.result?.ok && !document.hidden) {
      showSaveSuccess(message.result.kind);
    }
    if (message.type === "X_QUEUE_RESULT") {
      const candidate = activeCandidate?.src === message.srcUrl ? activeCandidate : null;
      showQueueResult(message.result, candidate);
    }

    return undefined;
  });

  function scheduleRefresh() {
    if (!refreshTimer && activeCandidate) refreshTimer = window.setTimeout(refreshActiveButton, 80);
  }

  function refreshActiveButton() {
    refreshTimer = 0;
    if (!activeCandidate) {
      return;
    }

    const candidate = lastPointerPoint ?
      getCandidateAtPoint(lastPointerPoint.x, lastPointerPoint.y) :
      refreshCandidate(activeCandidate);

    if (candidate) {
      showButtonForCandidate(candidate, true);
    } else if (isOverGroup()) {
      showButtonForCandidate(refreshCandidate(activeCandidate), true);
    } else {
      hideButton();
    }
  }

  function refreshPostControls() {
    postTimer = 0;
    const mounted = new Set();
    for (const { group, menu, before = menu, parent = before?.parentElement } of photoGroups.getPostGroups(extractMediaUrls)) {
      if (!parent || mounted.has(group.root)) continue;
      mounted.add(group.root);
      const previous = postControls.get(group.root);
      const controls = previous?.controls || createControls(true, group.root);
      if (previous && !sameGroup(previous.group, group)) setCutFeedback(controls);
      setGroupCount(controls, group);
      if (controls.parentElement !== parent || (before && controls.nextElementSibling !== before)) {
        parent.insertBefore(controls, before || null);
      }
      postControls.set(group.root, { controls, group });
    }
    // Virtualized feeds reuse both the article and the menu for later posts.
    for (const [root, { controls }] of postControls) {
      if (mounted.has(root)) continue;
      controls.remove();
      postControls.delete(root);
    }
  }

  function setGroupCount(controls, group) {
    const badge = controls.querySelector(".x-photo-saver-count");
    const label = group.count ? String(group.count) : "";
    if (badge.textContent !== label) badge.textContent = label;
  }

  function createControls(all = false, postRoot = null) {
    const controls = document.createElement("div");
    if (!postRoot) controls.id = all ? GROUP_ID : CONTROLS_ID;
    controls.className = "x-photo-saver-controls";
    if (postRoot) controls.classList.add("x-photo-saver-post-controls", "is-visible");
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", all ? "保存本帖全部图片和视频" : "保存图片或视频");

    const cut = document.createElement("button");
    if (!postRoot) cut.id = all ? "x-photo-saver-all-button" : "x-photo-saver-button";
    cut.className = "x-photo-saver-button";
    cut.type = "button";
    cut.title = all ? "按当前设置保存本帖全部图片和视频" : "按当前设置保存图片或视频";
    cut.innerHTML = '<span class="x-photo-saver-icon" aria-hidden="true">↓</span>' + (all ? "Cut All" : "Cut");
    if (all) {
      const count = document.createElement("span");
      count.className = "x-photo-saver-count";
      cut.appendChild(count);
    }

    const photos = document.createElement("button");
    if (!postRoot) photos.id = all ? "x-photo-saver-all-library" : "x-photo-saver-library";
    photos.className = "x-photo-saver-library";
    photos.type = "button";
    photos.title = all ? "保存本帖全部图片和视频到「照片」图库，不加入相册" : "保存到「照片」图库，不加入相册";
    photos.setAttribute("aria-label", photos.title);
    photos.appendChild(createPhotosIcon());

    const feedback = document.createElement("span");
    feedback.className = "x-photo-saver-feedback";
    feedback.setAttribute("role", "status");
    controls.append(cut, photos, feedback);
    controls.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      event.preventDefault();
      event.stopPropagation();
      if (!button) return;
      if (all) {
        const group = postRoot ? postControls.get(postRoot)?.group : activeGroup;
        if (group && !collecting.has(group.root)) {
          saveGroup(controls, group, CutShutterSound.prepare(), button === photos);
        }
      } else if (activeCandidate) {
        saveCandidate(activeCandidate, CutShutterSound.prepare(), button === photos);
      }
    });
    if (postRoot) {
      // Keep pointer and keyboard activation local, even inside a clickable post.
      for (const type of ["pointerdown", "mousedown", "keydown", "keyup"]) {
        controls.addEventListener(type, (event) => event.stopPropagation());
      }
    } else {
      getOverlayRoot().appendChild(controls);
    }
    return controls;
  }

  function createPhotosIcon() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 32 32");
    svg.setAttribute("aria-hidden", "true");
    const colors = ["#ffac00", "#ffdf00", "#87d731", "#00c8ab", "#2898ff", "#7856e9", "#f33a95", "#ff4737"];
    colors.forEach((color, i) => {
      const petal = document.createElementNS(ns, "rect");
      petal.setAttribute("x", "11.5");
      petal.setAttribute("y", "0.5");
      petal.setAttribute("width", "9");
      petal.setAttribute("height", "14.5");
      petal.setAttribute("rx", "4.5");
      petal.setAttribute("fill", color);
      petal.setAttribute("fill-opacity", "0.82");
      petal.setAttribute("transform", `rotate(${45 * i} 16 16)`);
      svg.appendChild(petal);
    });
    return svg;
  }

  function groupBounds(group, candidate) {
    if (group.root === candidate.element) return candidate.rect;
    const box = group.root.getBoundingClientRect();
    if (PLATFORM !== "x") return box;

    // X adds gutters to the scrolling strip, including after the final photo.
    const tiles = group.items.map(({ link }) => (link.querySelector('[data-testid="tweetPhoto"]') || link)
      .getBoundingClientRect()).filter((tile) => tile.width && tile.height);
    if (!tiles.length) return box;
    return {
      left: Math.max(box.left, Math.min(...tiles.map((tile) => tile.left))),
      right: Math.min(box.right, Math.max(...tiles.map((tile) => tile.right))),
      top: Math.max(box.top, Math.min(...tiles.map((tile) => tile.top))),
      bottom: Math.min(box.bottom, Math.max(...tiles.map((tile) => tile.bottom)))
    };
  }

  // Text blocks often occupy the full row even when the last line ends early.
  // Check the actual line boxes before making room for the toolbar.
  function rowOccupied(left, top, width, height) {
    const seen = new Set();
    const range = document.createRange();
    for (let y = top + 2; y < top + height; y += 12) {
      for (let x = left + 3; x < left + width; x += 16) {
        const node = getPageHitTarget(x, y);
        if (!node || seen.has(node)) continue;
        seen.add(node);
        if (node.closest('button, a, svg, img, video, input, [role="button"]')) return true;
        for (const child of node.childNodes) {
          if (child.nodeType !== Node.TEXT_NODE || !child.textContent.trim()) continue;
          range.selectNodeContents(child);
          if (Array.from(range.getClientRects()).some((rect) => rect.right > left && rect.left < left + width &&
            rect.bottom > top && rect.top < top + height)) return true;
        }
      }
    }
    return false;
  }

  function releaseRow() {
    reservedRow?.classList.remove("x-photo-saver-space");
    reservedRow = null;
  }

  function positionControls(controls, candidate, groupControls) {
    const { element } = candidate;
    const viewer = element.closest('[role="dialog"], [data-testid="swipe-to-dismiss"]');
    const minTop = viewer && (IS_BSKY || PLATFORM === "x") ? 64 : BUTTON_MARGIN;
    let box = activeGroup && groupBounds(activeGroup, candidate);
    if (groupControls) {
      const width = groupControls.getBoundingClientRect().width;
      const height = groupControls.offsetHeight;
      const left = clamp(box.right - width, BUTTON_MARGIN, window.innerWidth - width - BUTTON_MARGIN);
      let top = box.top - height - GROUP_GAP;
      if (top >= 0 && !reservedRow && !viewer && activeGroup.root !== element &&
          rowOccupied(left, top, width, height)) {
        reservedRow = activeGroup.root;
        reservedRow.classList.add("x-photo-saver-space");
        candidate.rect = getUsefulRect(element);
        box = groupBounds(activeGroup, candidate);
        top = box.top - height - GROUP_GAP;
      }
      if (top < BUTTON_MARGIN && box.bottom + GROUP_GAP + height < window.innerHeight) {
        top = box.bottom + GROUP_GAP;
      }
      groupControls.style.left = `${left}px`;
      groupControls.style.top = `${Math.round(Math.max(top, BUTTON_MARGIN))}px`;
    }
    const { rect } = candidate;
    const left = clamp(rect.left + BUTTON_MARGIN, Math.max(box?.left ?? rect.left, 0) + BUTTON_MARGIN,
      Math.min(box?.right ?? rect.right, window.innerWidth) - controls.offsetWidth - BUTTON_MARGIN);
    const top = clamp(rect.top + BUTTON_MARGIN, minTop,
      Math.min(rect.bottom, window.innerHeight) - controls.offsetHeight - BUTTON_MARGIN);
    controls.style.left = `${Math.round(left)}px`;
    controls.style.top = `${Math.round(top)}px`;
  }

  function isOverGroup() {
    if (!activeGroup?.root.isConnected || !activeCandidate?.element.isConnected || !lastPointerPoint) return false;
    const { x, y } = lastPointerPoint;
    if (activeGroup.root.contains(getPageHitTarget(x, y))) return true;
    // Keep the controls reachable across the gap, including while the page rerenders.
    if (postControls.has(activeGroup.root)) return false;
    const toolbar = document.getElementById(GROUP_ID)?.getBoundingClientRect();
    if (!toolbar) return false;
    const box = groupBounds(activeGroup, activeCandidate);
    const above = reservedRow ? toolbar.height + GROUP_GAP * 2 : GROUP_GAP;
    return containsPoint(toolbar, x, y) || (x >= box.left && x <= box.right &&
      ((y >= box.top - above - 1 && y <= box.top) || (y >= box.bottom && y <= box.bottom + GROUP_GAP + 1)));
  }

  function handlePointerMove(event) {
    if (event.pointerType === "touch") {
      return;
    }

    lastPointerPoint = { x: event.clientX, y: event.clientY };

    if (isButtonTarget(event.target)) {
      cancelHide();
      return;
    }

    const candidate = getCandidateAtPoint(event.clientX, event.clientY);
    if (candidate) {
      showButtonForCandidate(candidate);
      return;
    }

    if (isOverGroup()) cancelHide();
    else scheduleHideButton();
  }

  function handlePointerOut(event) {
    if (!activeCandidate || isButtonTarget(event.relatedTarget)) {
      return;
    }

    const point = lastPointerPoint;
    if (!event.relatedTarget || !point || !containsPoint(activeCandidate.rect, point.x, point.y)) {
      scheduleHideButton();
    }
  }

  function sameGroup(a, b) {
    return Boolean(a && b && a.root === b.root && a.pageUrl === b.pageUrl);
  }

  function showButtonForCandidate(candidate, refresh = false) {
    cancelHide();
    const same = isSameCandidate(activeCandidate, candidate);
    if (same && !refresh) return;
    const controls = document.getElementById(CONTROLS_ID) || createControls();
    if (!same) {
      setCutFeedback(controls);
      const media = candidate.kind === "video" ? "视频" : "原图";
      controls.setAttribute("aria-label", "保存" + media);
      controls.querySelector(".x-photo-saver-button").title = "按当前设置保存" + media;
    }
    const group = getPhotoGroup(candidate);
    if (reservedRow && !sameGroup(activeGroup, group)) {
      releaseRow();
      candidate.rect = getUsefulRect(candidate.element);
    }
    let groupControls = document.getElementById(GROUP_ID);
    if (group && !postControls.has(group.root)) {
      groupControls ||= createControls(true);
      if (!sameGroup(activeGroup, group)) {
        setCutFeedback(groupControls, collecting.has(group.root) ? "正在读取…" : "");
      }
      setGroupCount(groupControls, group);
      groupControls.classList.add("is-visible");
    } else if (groupControls) {
      groupControls.classList.remove("is-visible");
      groupControls = null;
      releaseRow();
    }
    activeCandidate = candidate;
    activeGroup = group;
    positionControls(controls, candidate, group && groupControls);
    controls.classList.add("is-visible");
  }

  function hideButton() {
    releaseRow();
    activeCandidate = null;
    activeGroup = null;
    for (const controls of document.querySelectorAll(CONTROL_SELECTOR)) {
      setCutFeedback(controls);
      controls.classList.remove("is-visible");
    }
  }

  function scheduleHideButton() {
    cancelHide();
    hideTimer = window.setTimeout(hideButton, HIDE_DELAY_MS);
  }

  function cancelHide() {
    if (hideTimer) {
      window.clearTimeout(hideTimer);
      hideTimer = 0;
    }
  }

  function isButtonTarget(target) {
    return target instanceof Element && Boolean(target.closest(CONTROL_SELECTOR));
  }

  function clamp(value, min, max) {
    if (max < min) {
      return min;
    }
    return Math.min(Math.max(value, min), max);
  }

  async function saveCurrentPhoto(preparedAudio) {
    return saveCandidate(getBestImageCandidate(), preparedAudio);
  }

  async function saveCandidate(candidate, preparedAudio, libraryOnly = false) {
    let result;
    try {
      if (!candidate) throw new Error("没有找到当前图片或视频。");
      let video;
      if (candidate.kind === "video") {
        video = candidate.element.isConnected && photoGroups.getVideo(candidate.element);
        if (!video?.srcUrl) throw new Error("视频地址尚未就绪，请打开原帖播放后再试。");
        const key = XPhotoSaverUrlUtils.getMediaKey;
        if (candidate.src && key(video.srcUrl, video.mediaId) !== key(candidate.src, candidate.mediaId)) {
          throw new Error("视频已切换，请重新选择。");
        }
      }
      result = await sendMessage({
        type: "X_SAVE_PHOTO",
        libraryOnly,
        ...(video ? { kind: "video", poster: video.poster, mediaId: video.mediaId, audioUrl: video.audioUrl } : {}),
        srcUrl: video?.srcUrl || candidate.src,
        pageUrl: video?.pageUrl || getCandidatePageUrl(candidate)
      });
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    showQueueResult(result, candidate);
    if (preparedAudio && result?.ok && !result.duplicate) {
      CutShutterSound.play(preparedAudio).catch(() => {});
    }
    return result;
  }

  function getPhotoGroup(candidate) {
    return photoGroups.getGroup(candidate.element, candidate.src, extractMediaUrls);
  }

  async function saveGroup(controls, group, preparedAudio, libraryOnly) {
    const header = controls.classList.contains("x-photo-saver-post-controls");
    const stillCurrent = () => controls.isConnected && sameGroup(
      header ? postControls.get(group.root)?.group : activeGroup, group
    );
    collecting.add(group.root);
    setCutFeedback(controls, "正在读取…");
    try {
      const current = header ? photoGroups.getPostGroups(extractMediaUrls)
        .find((item) => item.group.root === group.root)?.group : getPhotoGroup(activeCandidate);
      if (!sameGroup(current, group)) throw new Error("帖子已变化，请重新选择。");
      const photos = photoGroups.collect ? await photoGroups.collect(current) : current.photos;
      if (photos.length < 2) throw new Error("未找到完整的图片和视频，请打开原帖后重试。");
      const response = await sendMessage({ type: "X_SAVE_PHOTOS", libraryOnly, photos });
      if (!response?.ok) throw new Error(response?.error || "未能加入队列。");
      const unit = photos.some((item) => item.kind === "video") ? "项" : "张";
      const { results } = response;
      const added = results.filter((item) => item.ok && !item.duplicate).length;
      const errors = results.filter((item) => !item.ok);
      const skipped = results.length - added - errors.length;
      if (added) CutShutterSound.play(preparedAudio).catch(() => {});
      if (errors.length) {
        showToast(`已入队 ${added} ${unit}，跳过 ${skipped} ${unit}，${errors.length} ${unit}未入队。${errors[0].error}`, true);
      }
      if (added || skipped) {
        let label = added ? `${added} ${unit}已入队` : "已全部跳过";
        if (added && skipped) label = `入队 ${added} · 跳过 ${skipped}`;
        if (!added && results.every((item) => item.message === results[0].message)) label = results[0].message;
        if (stillCurrent()) showFeedback(controls, label);
        else if (!errors.length) showToast(label);
      }
    } catch (error) {
      showQueueError(error.message);
    } finally {
      collecting.delete(group.root);
      if (stillCurrent() && !feedbackTimers.has(controls)) setCutFeedback(controls);
    }
  }

  function getBestImageCandidate() {
    const candidates = collectMediaCandidates().filter((candidate) => {
      return isUsableCandidate(candidate);
    });

    if (IS_BSKY) {
      const dialogPhoto = candidates.find(({ element, rect }) =>
        element.closest('[role="dialog"]') && containsPoint(rect, window.innerWidth / 2, window.innerHeight / 2));
      if (dialogPhoto) return dialogPhoto;
    }
    const hovered = candidates.find((item) => isSameCandidate(activeCandidate, item));
    if (hovered) return hovered;
    candidates.sort((a, b) => b.area - a.area || Number(b.kind === "video") - Number(a.kind === "video"));
    return candidates[0] || null;
  }

  function getCandidateAtPoint(x, y) {
    const hitTarget = getPageHitTarget(x, y);
    if (!hitTarget || hitTarget === document.body || hitTarget === document.documentElement) {
      return null;
    }

    const candidates = collectMediaCandidates({ x, y }).filter((candidate) =>
      isCandidateForHitTarget(candidate, hitTarget) && isUsableCandidate(candidate, true));

    // A paused player may mount a nearly identical image on top of the video.
    candidates.sort((a, b) => Number(b.kind === "video") - Number(a.kind === "video") ||
      Number(Boolean(b.src)) - Number(Boolean(a.src)) || a.area - b.area);
    return candidates[0] || null;
  }

  function getPageHitTarget(x, y) {
    if (typeof document.elementsFromPoint === "function") {
      const elements = document.elementsFromPoint(x, y);
      return elements.find((element) => !isExtensionOverlayElement(element)) || null;
    }

    const element = document.elementFromPoint(x, y);
    return element && !isExtensionOverlayElement(element) ? element : null;
  }

  function isExtensionOverlayElement(element) {
    return element instanceof Element && Boolean(element.closest(
      `${CONTROL_SELECTOR}, #${TOAST_ID}, #${SUCCESS_ID}`
    ));
  }

  function isCandidateForHitTarget(candidate, hitTarget) {
    if (!(candidate.element instanceof Element) || !(hitTarget instanceof Element)) {
      return false;
    }

    const mediaElement = candidate.element.tagName === "SOURCE" && candidate.element.parentElement ?
      candidate.element.parentElement :
      candidate.element;
    if (mediaElement === hitTarget || mediaElement.contains(hitTarget) || hitTarget.contains(mediaElement)) {
      return true;
    }

    // Reels sometimes use a separate gesture layer above a blob player.
    if (candidate.kind === "video") {
      for (let node = mediaElement.parentElement; node && node !== document.body; node = node.parentElement) {
        const box = node.getBoundingClientRect();
        if (box.width > candidate.rect.width + 32 || box.height > candidate.rect.height + 64) break;
        if (node.contains(hitTarget)) return true;
      }
    }

    // Instagram puts a transparent sibling over the photo to handle gestures.
    if (PLATFORM === "instagram" && mediaElement.closest('[role="button"]')?.contains(hitTarget)) return true;

    const mediaContainer = mediaElement.closest(MEDIA_HIT_CONTAINER_SELECTOR);
    return Boolean(mediaContainer && mediaContainer.contains(hitTarget));
  }

  function refreshCandidate(candidate) {
    if (!candidate || !candidate.element || !document.documentElement.contains(candidate.element)) {
      return null;
    }

    const rect = getUsefulRect(candidate.element);
    const area = rect.width * rect.height;
    const visible = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
      rect.top < window.innerHeight && rect.left < window.innerWidth;

    return {
      ...candidate,
      rect,
      area,
      visible
    };
  }

  function isUsableCandidate(candidate, hovering = false) {
    if (!candidate.visible || candidate.area < 64 * 64) return false;
    if (candidate.kind === "video") return candidate.area >= 100 * 100 || hovering;
    // Small tiles in a multi-photo grid are still valid hover targets.
    if (candidate.area < MIN_IMAGE_AREA && (!hovering || !getPhotoGroup(candidate))) {
      return false;
    }

    // Bluesky link previews also use feed_thumbnail, but aren't post photos.
    if (IS_BSKY && candidate.element.closest('a[href]:not([href*="/post/"])')) return false;

    try {
      XPhotoSaverUrlUtils.normalizeMediaImageUrl(candidate.src, location.href);
      return true;
    } catch (_error) {
      return false;
    }
  }

  function collectMediaCandidates(point) {
    const candidates = [];
    const meta = PLATFORM === "instagram" || PLATFORM === "threads";
    for (const element of document.querySelectorAll(MEDIA_SELECTOR)) {
      if (element.tagName === "SOURCE" && element.closest("video")) continue;
      const rect = getUsefulRect(element);
      const area = rect.width * rect.height;
      if (area < 64 * 64 || rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight ||
          rect.left >= window.innerWidth || (point && !containsPoint(rect, point.x, point.y))) continue;
      const info = { element, rect, area, visible: true };
      const player = element.matches(VIDEO_SELECTOR);
      if (player || (meta && element.tagName === "IMG")) {
        const video = photoGroups.getVideo(element);
        if (video || player) {
          candidates.push({ ...info, kind: "video", src: video?.srcUrl || "", mediaId: video?.mediaId });
          continue;
        }
      }
      for (const src of extractMediaUrls(element)) candidates.push({ ...info, src });
    }
    return candidates;
  }

  function extractMediaUrls(element) {
    const values = [
      element.currentSrc,
      element.src,
      element.getAttribute && element.getAttribute("src"),
      element.srcset,
      element.getAttribute && element.getAttribute("srcset"),
      element.getAttribute && element.getAttribute("style")
    ].filter(Boolean);

    const urls = [];
    for (const value of values) {
      urls.push(...extractMediaUrlsFromText(String(value)));
    }
    return XPhotoSaverUrlUtils.sortMediaImageUrlsByQuality(Array.from(new Set(urls)));
  }

  function extractMediaUrlsFromText(text) {
    const urls = [];
    const regex = /https:\/\/[^"')\s,]+/g;
    let match = regex.exec(text);
    while (match) {
      urls.push(match[0]);
      match = regex.exec(text);
    }
    return urls;
  }

  function getUsefulRect(element) {
    const rect = element.getBoundingClientRect();
    if (IS_BSKY && element.naturalWidth && element.naturalHeight &&
        element.closest('[role="dialog"]') && getComputedStyle(element).objectFit === "contain") {
      const scale = Math.min(rect.width / element.naturalWidth, rect.height / element.naturalHeight);
      const width = element.naturalWidth * scale;
      const height = element.naturalHeight * scale;
      return new DOMRect(rect.left + (rect.width - width) / 2, rect.top + (rect.height - height) / 2, width, height);
    }
    if (rect.width > 0 && rect.height > 0) {
      return rect;
    }

    const parent = element.parentElement;
    return parent ? parent.getBoundingClientRect() : rect;
  }

  function containsPoint(rect, x, y) {
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }

  function getCandidatePageUrl(candidate) {
    if (IS_BSKY) return CutBskyPhotos.getPageUrl(candidate.element, candidate.src);
    const link = findPostLink(candidate.element);
    return link ? new URL(link.href, location.href).toString() : location.href;
  }

  function findPostLink(element) {
    if (!(element instanceof Element)) {
      return null;
    }

    const closestStatusLink = element.closest('a[href*="/status/"], a[href*="/statuses/"], a[href*="/post/"], a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]');
    if (closestStatusLink) {
      return closestStatusLink;
    }

    const article = element.closest("article");
    if (!article) {
      return null;
    }

    const photoLink = article.querySelector('a[href*="/status/"][href*="/photo/"], a[href*="/statuses/"][href*="/photo/"], a[href*="/post/"], a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]');
    if (photoLink) {
      return photoLink;
    }

    return article.querySelector('a[href*="/status/"], a[href*="/statuses/"], a[href*="/post/"], a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]');
  }

  function handleKeydown(event) {
    if (!event.repeat && event.altKey && event.shiftKey && event.code === "KeyS") {
      event.preventDefault();
      saveCurrentPhoto(CutShutterSound.prepare());
    }
  }

  function sendMessage(message) {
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

  function isSameCandidate(a, b) {
    return Boolean(a && b && a.element === b.element && a.src === b.src);
  }

  function showQueueResult(result, candidate) {
    if (!result?.ok) {
      showQueueError(result?.error || "未能加入队列。");
      return;
    }

    const controls = document.getElementById(CONTROLS_ID);
    if (!controls || !isSameCandidate(activeCandidate, candidate)) {
      if (result.duplicate) showToast(result.message);
      return;
    }

    showFeedback(controls, result.duplicate ? result.message : "已加入队列");
  }

  function showQueueError(error) {
    const needsRefresh = /context invalidated|receiving end does not exist|message port closed/i.test(error);
    showToast(needsRefresh ? "请刷新页面后再 Cut。" : error, true);
  }

  function showFeedback(controls, label) {
    setCutFeedback(controls, `✓ ${label}`);
    feedbackTimers.set(controls, window.setTimeout(() => setCutFeedback(controls), QUEUE_FEEDBACK_MS));
  }

  function setCutFeedback(controls, label = "") {
    window.clearTimeout(feedbackTimers.get(controls));
    feedbackTimers.delete(controls);
    controls.classList.toggle("is-queued", Boolean(label));
    controls.querySelector(".x-photo-saver-feedback").textContent = label;
  }

  function showToast(message, isError = false) {
    const existing = document.getElementById(TOAST_ID);
    if (existing) {
      existing.remove();
    }

    const toast = document.createElement("div");
    toast.id = TOAST_ID;
    toast.className = "x-photo-saver-toast";
    toast.classList.toggle("is-error", isError);
    toast.setAttribute("role", isError ? "alert" : "status");
    toast.textContent = message;
    getOverlayRoot().appendChild(toast);
    window.setTimeout(() => toast.remove(), 3200);
  }

  function getOverlayRoot() {
    return document.body || document.documentElement;
  }

  function showSaveSuccess(kind) {
    let toast = document.getElementById(SUCCESS_ID);
    if (!toast) {
      toast = document.createElement("div");
      toast.id = SUCCESS_ID;
      toast.className = "x-photo-saver-toast";
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-atomic", "true");
      getOverlayRoot().appendChild(toast);
      successCount = 0;
      successHasVideo = false;
    }

    successCount += 1;
    successHasVideo ||= kind === "video";
    toast.textContent = successCount === 1 ? "已保存" : `已保存 ${successCount} ${successHasVideo ? "项" : "张"}`;
    window.clearTimeout(successTimer);
    successTimer = window.setTimeout(() => toast.remove(), SUCCESS_MS);
  }
})();
