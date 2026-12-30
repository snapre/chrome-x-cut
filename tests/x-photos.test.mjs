import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import XPhotoSaverUrlUtils from "../src/url-utils.js";

const script = readFileSync(new URL("../src/x-photos.js", import.meta.url), "utf8");
const pageUrl = "https://x.com/test/status/123";
const photo = (id) => `https://pbs.twimg.com/media/${id}?format=jpg&name=small`;

function fixture() {
  const links = [];
  const location = new URL(pageUrl);
  const post = { querySelectorAll: () => links };
  const strip = {
    parentElement: post, scrollLeft: 75, clientWidth: 580, scrollWidth: 2700,
    getBoundingClientRect: () => ({ left: 25 }),
    scrollTo({ left }) { this.scrollLeft = left; },
    scrollBy({ left }) { this.scrollLeft += left; }
  };
  const row = { parentElement: strip, contains: (item) => links.includes(item) };
  const api = runInNewContext(script + "\nCutXPhotos", {
    location, document: post, XPhotoSaverUrlUtils, getComputedStyle: () => ({ overflowX: "auto" }),
    setTimeout: (fn) => fn()
  });
  function add(n, src = photo(n), url = pageUrl) {
    const link = Object.assign(new URL(`${url}/photo/${n}`), {
      parentElement: row, isConnected: true, closest: () => post,
      getBoundingClientRect: () => ({ left: 25 + (n - 1) * 450 - strip.scrollLeft }),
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
    document: { querySelectorAll: () => [menu] }, location, XPhotoSaverUrlUtils,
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
