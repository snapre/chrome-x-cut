import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import XPhotoSaverUrlUtils from "../src/url-utils.js";

const script = readFileSync(new URL("../src/meta-photos.js", import.meta.url), "utf8");
const src = (id) => `https://scontent.cdninstagram.com/media/${id}.jpg?oh=signed`;
const urls = (photos) => Array.from(photos, (item) => item.srcUrl);
const extract = (img) => [img.src];

function setup(host, data = [], strips = []) {
  const scripts = [{ textContent: JSON.stringify(data) }];
  return runInNewContext(script + "\nCutMetaPhotos", {
    XPhotoSaverUrlUtils, location: new URL(`https://www.${host}/`),
    document: { querySelectorAll: (selector) => selector.startsWith("script") ? scripts : strips },
    getComputedStyle: (element) => element.style,
    setTimeout: (fn) => fn()
  });
}

function post(code, ...ids) {
  return {
    code, user: { username: "author" },
    carousel_media: ids.map((id) => ({
      media_type: id === "video" ? 2 : 1,
      image_versions2: { candidates: [{ url: src(id) + "&stp=s320x320" }, { url: src(id) }] }
    }))
  };
}

test("Meta uses the matching carousel, keeping order and signed originals while excluding videos and duplicates", async () => {
  const data = [post("other", "a", "b"), post("target", "1", "video", "2", "1", "3")];
  const element = { closest: () => null };
  for (const [host, path] of [["instagram.com", "/p/target/"], ["threads.net", "/@author/post/target"]]) {
    const api = setup(host, data);
    const group = api.getGroup(element, src("2") + "&stp=s320x320", extract);
    assert.equal(group.count, 3);
    assert.equal(group.pageUrl, `https://www.${host}${path}`);
    assert.deepEqual(urls(await api.collect(group)), ["1", "2", "3"].map(src));
    assert.equal(api.getGroup(element, src("unrelated"), extract), null);
    const unrelatedLink = { closest: () => ({ href: `https://www.${host}/p/different/` }) };
    assert.equal(api.getGroup(unrelatedLink, src("2"), extract), null);
  }
});

test("No batch button for a mixed single photo, ambiguous match, or incomplete post", () => {
  const incomplete = post("broken", "a", "b", "c");
  incomplete.carousel_media[2].image_versions2.candidates = [{ url: "https://unrelated.example/c.jpg" }];
  const api = setup("instagram.com", [
    post("single", "one", "video"), post("first", "shared", "1"), post("second", "shared", "2"), incomplete
  ]);
  for (const id of ["one", "shared", "a"]) assert.equal(api.getGroup({ closest: () => null }, src(id), extract), null);
});

test("Threads uses all pictures in the local horizontal strip without adjacent posts", async () => {
  const api = setup("threads.com");
  const strip = {
    style: { overflowX: "auto" }, matches: () => false, childElementCount: 4,
    querySelectorAll: () => strip.children,
    querySelector: (key) => key.includes("href") ? new URL("https://www.threads.com/@alex/post/abc/media") : null,
    children: ["a", "b", "video", "c"].map((id) => ({
      querySelector: (key) => key === "video" ? id === "video" : { src: src(id) }
    }))
  };
  const group = api.getGroup({ parentElement: strip, closest: () => null }, src("b"), extract);
  assert.equal(group.root, strip);
  assert.equal(group.pageUrl, "https://www.threads.com/@alex/post/abc");
  assert.deepEqual(urls(await api.collect(group)), ["a", "b", "c"].map(src));
});

function instagram({ blocked = false } = {}) {
  const api = setup("instagram.com");
  let position = 2;
  let rendering = false;
  const slides = ["a", "b", "c", "d", "e", "f"].map((id, i) => ({
    style: { transform: `translateX(${i * 400}px)` }, getBoundingClientRect: () => ({ left: 0 }),
    querySelector: (key) => key === "img" ? { src: src(id) } : null
  }));
  const root = {
    clientWidth: 400, getBoundingClientRect: () => ({ left: 0 }),
    querySelector: () => new URL("https://www.instagram.com/p/abc/c/456/"),
    querySelectorAll() {
      if (rendering) {
        rendering = false;
        return [];
      }
      return [
        { ariaLabel: "返回", click() { position--; } },
        { ariaLabel: "下一步", click() { position++; rendering = true; } }
      ].filter((item) => !blocked || position !== 3 || item.ariaLabel === "返回");
    }
  };
  const list = {
    closest: () => ({ parentElement: root }), isConnected: true, scrollWidth: slides.length * 400,
    firstElementChild: { style: { width: "1px" }, querySelector: () => null },
    get children() { return [this.firstElementChild, ...this.querySelectorAll()]; },
    querySelectorAll: () => slides.filter((_, i) => Math.abs(i - position) <= 1),
    querySelector: (key) => key.startsWith(":scope") ? slides[position] : null
  };
  const group = api.getGroup({ closest: () => list }, src("c"), extract);
  return { api, group, position: () => position };
}

test("Instagram reads lazy slides in order and returns to the starting position", async () => {
  const { api, group, position } = instagram();
  assert.equal(group.count, null);
  assert.equal(group.pageUrl, "https://www.instagram.com/p/abc/");
  assert.deepEqual(urls(await api.collect(group)), ["a", "b", "c", "d", "e", "f"].map(src));
  assert.equal(position(), 2);
});

test("An incomplete carousel never returns a partial list as complete", async () => {
  const { api, group, position } = instagram({ blocked: true });
  await assert.rejects(api.collect(group), /未加载完整/);
  assert.equal(position(), 2);
});

test("Header controls stay inside each post and ignore single images and quotes without their own menu", () => {
  for (const host of ["threads.com", "instagram.com"]) {
    const threads = host === "threads.com";
    const menu = { parentElement: { childElementCount: 1 } };
    function carousel(ids, headerId, button) {
      const post = {
        childElementCount: 2,
        matches: (selector) => selector === "article",
        querySelectorAll: (selector) => selector.startsWith("svg") ?
          [{ getAttribute: () => threads ? "更多" : "More options", closest: () => button }] :
          [new URL(`https://www.${host}/${threads ? "@author/post" : "p"}/${headerId}/`)]
      };
      const strip = {
        childElementCount: 2, style: { overflowX: "auto" }, parentElement: post,
        matches: () => false, querySelector: () => null,
        closest: () => ({ parentElement: strip }), querySelectorAll: () => images
      };
      const images = ids.map((id) => ({
        parentElement: strip, src: src(id), closest: (selector) => selector === "ul" ? strip : null
      }));
      return strip;
    }
    const valid = carousel(["a", "b"], "first", menu);
    const quote = carousel(["c", "d"], "parent", {});
    const single = carousel(["e"], "single", {});
    const api = setup(host, [post("first", "a", "b"), post("quoted", "c", "d"), post("single", "e")],
      [single, valid, quote]);
    const groups = api.getPostGroups(extract);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].menu, menu);
    assert.equal(groups[0].before, menu.parentElement);
    assert.equal(groups[0].group.root, valid);
  }
});
