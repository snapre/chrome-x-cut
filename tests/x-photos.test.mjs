import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import XPhotoSaverUrlUtils from "../src/url-utils.js";

const script = readFileSync(new URL("../src/x-photos.js", import.meta.url), "utf8");
const pageUrl = "https://x.com/test/status/123";
const photo = (id) => `https://pbs.twimg.com/media/${id}?format=jpg&name=small`;
const emptyVideos = { getPostVideos: () => [], getVideoByPoster: () => null };

function fixture() {
  const links = [];
  const location = new URL(pageUrl);
  const post = { querySelectorAll: (selector) => selector.includes("/photo/") ? links : [] };
  const strip = {
    parentElement: post, scrollLeft: 75, clientWidth: 580, scrollWidth: 2700,
    getBoundingClientRect: () => ({ left: 25 }),
    scrollTo({ left }) { this.scrollLeft = left; },
    scrollBy({ left }) { this.scrollLeft += left; }
  };
  const row = { parentElement: strip, contains: (item) => links.includes(item) };
  const api = runInNewContext(script + "\nCutXPhotos", {
    location, document: post, XPhotoSaverUrlUtils, CutVideos: emptyVideos, getComputedStyle: () => ({ overflowX: "auto" }),
    setTimeout: (fn) => fn()
  });
  function add(n, src = photo(n), url = pageUrl) {
    const link = Object.assign(new URL(`${url}/photo/${n}`), {
      parentElement: row, isConnected: true, closest: () => post,
      getBoundingClientRect: () => ({ left: 25 + (n - 1) * 450 - strip.scrollLeft }),
      querySelector: () => null,
      querySelectorAll: () => src ? [{ src }] : []
    });
    links.push(link);
    return { link, src, closest: () => link };
  }
  return { add, location, strip, getGroup: (img) => api.getGroup(img, img.src), collect: api.collect };
}

test("X collects six photos in post order across a clipped strip, excluding another status and duplicate variants", async () => {
  const { add, getGroup, strip, collect } = fixture();
  const first = add(1);
  add(2, photo("other"), "https://x.com/quote/status/567");
  add(1, photo(1).replace("small", "large"));
  assert.equal(getGroup(first), null);
  for (const i of [4, 2, 3, 6, 5]) add(i);
  const group = getGroup(first);
  assert.equal(group.root, strip);
  assert.equal(group.count, 6);
  const results = await collect(group);
  assert.deepEqual(Array.from(results, (value) => value.srcUrl), [1, 2, 3, 4, 5, 6].map(photo));
  assert.equal(results[5].pageUrl, pageUrl + "/photo/6");
  assert.equal(strip.scrollLeft, 75);
});

test("X waits for a lazy photo and restores the strip even if a slot cannot load", async () => {
  const { add, getGroup, strip, collect } = fixture();
  const first = add(1);
  add(2);
  const third = add(3, "");
  third.link.querySelectorAll = () => strip.scrollLeft >= 900 ? [{ src: photo(3) }] : [];
  const group = getGroup(first);
  assert.equal(group.count, 3);
  assert.equal((await collect(group))[2].srcUrl, photo(3));
  assert.equal(strip.scrollLeft, 75);
  add(4, "");
  await assert.rejects(collect(getGroup(first)), /未加载完整/);
  assert.equal(strip.scrollLeft, 75);
});

test("X lightbox uses the underlying group only when the post, slot and resource match", () => {
  const { add, location, getGroup } = fixture();
  add(1);
  add(2);
  location.pathname += "/photo/2";
  const viewer = { src: photo(2).replace("small", "orig"), closest: (selector) => selector.includes("dialog") };
  assert.equal(getGroup(viewer).root, viewer);
  viewer.src = photo(1);
  assert.equal(getGroup(viewer), null);
});

test("X shopping carousel gets one toolbar by More and keeps the post as source", async () => {
  const location = new URL("https://x.com/home");
  const images = [];
  const quote = { querySelector: () => ({}) };
  const post = {
    contains: (node) => node === quote,
    querySelectorAll(selector) {
      if (selector.includes("/photo/")) return [];
      if (selector.includes("/status/")) return [permalink];
      if (selector.includes("pbs.twimg.com")) return images;
      return [];
    }
  };
  const actions = { parentElement: post, children: [{}, {}], closest: () => null };
  const menu = { parentElement: actions, closest: () => post };
  const permalink = Object.assign(new URL(pageUrl), {
    parentElement: actions, closest: () => post, querySelector: (selector) => selector === "time"
  });
  const row = { parentElement: post, contains: (image) => images.includes(image) };
  function card(id, quoted = false) {
    const tile = {
      parentElement: row, contains: (image) => image.parentElement === tile,
      closest: () => quoted ? quote : null
    };
    const image = {
      src: photo(id), parentElement: tile,
      closest(selector) {
        if (selector.includes("article")) return post;
        return null;
      }
    };
    images.push(image);
    return image;
  }
  const api = runInNewContext(script + "\nCutXPhotos", {
    document: { querySelectorAll: () => [menu] }, location, XPhotoSaverUrlUtils, CutVideos: emptyVideos,
    getComputedStyle: () => ({ display: "flex", flexDirection: "row" })
  });
  const first = card("a");
  card("a").src = photo("a").replace("small", "orig");
  card("quote", true);
  assert.equal(api.getPostGroups().length, 0);
  card("b");
  const groups = api.getPostGroups();
  assert.equal(groups.length, 1);
  const [{ group, before }] = groups;
  assert.equal(before, menu);
  assert.equal(group.root, row);
  assert.equal(group.count, 2);
  assert.equal(api.getGroup(first, first.src).root, group.root);
  assert.deepEqual(Array.from(await api.collect(group), (item) => [item.srcUrl, item.pageUrl]),
    [[photo("a"), pageUrl], [photo("b"), pageUrl]]);
  // On a detail page the permalink can be present without a <time> element.
  permalink.querySelector = () => null;
  assert.equal(api.getPostGroups().length, 0);
  location.href = pageUrl;
  assert.equal(api.getPostGroups((node) => [node.src])[0].group.count, 2);
});

const poster = (id) => `https://pbs.twimg.com/ext_tw_video_thumb/${id}/pu/img/image.jpg`;
const movie = (id) => `https://video.twimg.com/ext_tw_video/${id}/pu/vid/1280x720/clip.mp4?tag=12`;
const videoRecord = (id, index) => ({
  kind: "video", index, pageUrl, srcUrl: movie(id), poster: poster(id), mediaId: String(id)
});

function mixedFixture(records = []) {
  const location = new URL("https://x.com/home");
  const players = [];
  const links = [];
  const tiles = [];
  const post = {
    querySelectorAll(selector) {
      if (selector.includes("/photo/")) return links;
      if (selector.includes("/status/")) return [permalink];
      if (selector.includes("videoComponent")) return players;
      return [];
    }
  };
  const row = { parentElement: post, contains: (node) => tiles.includes(node), closest: () => null };
  const head = { parentElement: post, children: [{}, {}], closest: () => null };
  const menu = { parentElement: head, closest: () => post };
  const permalink = Object.assign(new URL(pageUrl), {
    parentElement: head, closest: () => post, querySelector: (selector) => selector === "time"
  });
  const CutVideos = {
    getPostVideos: (id) => id === "123" ? records : [],
    getVideoByPoster: (src) => records.find((item) => item.poster === src)
  };
  const api = runInNewContext(script + "\nCutXPhotos", {
    document: { querySelectorAll: (selector) => selector.includes("article") ? [post] : [menu] },
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, location, XPhotoSaverUrlUtils, CutVideos,
    getComputedStyle: () => ({ display: "flex", flexDirection: "row" }), setTimeout: (fn) => fn()
  });
  function addPhoto(n) {
    const link = Object.assign(new URL(`${pageUrl}/photo/${n}`), {
      parentElement: row, isConnected: true, closest: () => post,
      querySelector: () => null, querySelectorAll: () => [{ src: photo(n) }]
    });
    links.push(link);
    tiles.push(link);
    return { closest: (selector) => selector.includes("/photo/") ? link : post };
  }
  function addVideo(id, currentSrc = "blob:https://x.com/example", viewer = false) {
    const element = {
      tagName: "VIDEO", isConnected: true, parentElement: row,
      currentSrc, poster: id && poster(id), matches: () => false, querySelector: () => null,
      closest(selector) {
        if (selector.includes("article") && !viewer) return post;
        if (selector.includes("dialog") && viewer) return element;
        return null;
      },
      compareDocumentPosition: (node) => tiles.indexOf(node) > tiles.indexOf(element) ? 4 : 2
    };
    if (!viewer) {
      players.push(element);
      tiles.push(element);
    }
    return element;
  }
  return { api, location, addPhoto, addVideo, CutVideos };
}

test("X uses post metadata for blob players, including unmounted clips in mixed post order", async () => {
  const { api, addPhoto, addVideo } = mixedFixture([videoRecord(200, 1), videoRecord(300, 3)]);
  const image = addPhoto(2);
  const video = addVideo(300);
  addPhoto(4);
  const item = api.getVideo(video);
  assert.equal(item.kind, "video");
  assert.equal(item.srcUrl, movie(300));
  const [{ group }] = api.getPostGroups();
  assert.equal(group.count, 4);
  assert.equal(group.root, api.getGroup(image, photo(2)).root);
  assert.equal(group.root, api.getGroup(video, item.srcUrl).root);
  const result = await api.collect(group);
  assert.deepEqual(Array.from(result, (entry) => entry.srcUrl), [movie(200), photo(2), movie(300), photo(4)]);
  assert.equal(result[0].kind, "video");
  assert.equal(result[0].poster, poster(200));
  assert.equal(result[2].mediaId, "300");
});

test("X direct players keep their position, deduplicate renditions and reject third-party URLs", () => {
  const { api, addPhoto, addVideo } = mixedFixture();
  addPhoto(1);
  const player = addVideo(200, movie(200));
  addPhoto(3);
  addVideo(200, movie(200).replace("1280x720", "640x360"));
  const [{ group }] = api.getPostGroups();
  assert.deepEqual(Array.from(group.photos, (entry) => entry.srcUrl), [photo(1), movie(200), photo(3)]);
  assert.equal(api.getVideo(player).pageUrl, pageUrl);
  player.currentSrc = "https://example.com/clip.mp4";
  assert.equal(api.getVideo(player), null);
});

test("X never treats an unresolved clip as a successful photo-only batch", async () => {
  const { api, addPhoto, addVideo, CutVideos } = mixedFixture();
  addPhoto(1);
  const clip = addVideo(200);
  assert.equal(api.getVideo(clip), null);
  const [{ group }] = api.getPostGroups();
  assert.equal(group.count, 2);
  await assert.rejects(api.collect(group), /视频尚未加载/);
  CutVideos.getVideoByPoster = () => videoRecord(200, 2);
  assert.equal((await api.collect(group))[1].srcUrl, movie(200));
});

test("X video lightbox matches the active slot and keeps other posts out of the batch", () => {
  const { api, location, addVideo } = mixedFixture([videoRecord(200, 1), videoRecord(300, 2)]);
  addVideo(200);
  addVideo(300);
  assert.equal(api.getPostGroups()[0].group.count, 2);
  const viewer = addVideo(null, "blob:https://x.com/lightbox", true);
  location.href = pageUrl + "/video/2";
  assert.equal(api.getVideo(viewer).srcUrl, movie(300));
  assert.equal(api.getGroup(viewer, movie(300)).root, viewer);
  assert.equal(api.getGroup(viewer, movie(200)), null);
  assert.equal(api.getGroup(viewer, movie(999)), null);
  location.href = "https://x.com/another/status/456/video/2";
  assert.equal(api.getVideo(viewer), null);
  assert.equal(api.getGroup(viewer, movie(300)), null);
});

test("X can save all clips from a partially mounted strip without guessing a single blob", () => {
  const { api, addVideo } = mixedFixture([videoRecord(200, 1), videoRecord(300, 2)]);
  assert.equal(api.getVideo(addVideo(null)), null);
  const [{ group }] = api.getPostGroups();
  assert.equal(group.count, 2);
  assert.deepEqual(Array.from(group.photos, (entry) => entry.srcUrl), [movie(200), movie(300)]);
});

test("X HLS fallback must match the player's poster identity", () => {
  const { api, addVideo, CutVideos } = mixedFixture();
  const player = addVideo(200);
  const manifest = "https://video.twimg.com/ext_tw_video/200/pu/pl/playlist.m3u8?tag=12";
  CutVideos.getVideoByPoster = () => ({ kind: "video", mediaId: "200", srcUrl: manifest });
  assert.equal(api.getVideo(player).srcUrl, manifest);
  player.poster = poster(300);
  assert.equal(api.getVideo(player), null);
});
