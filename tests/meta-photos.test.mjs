import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import XPhotoSaverUrlUtils from "../src/url-utils.js";

const script = ["meta-video", "meta-photos"].map((name) =>
  readFileSync(new URL(`../src/${name}.js`, import.meta.url), "utf8")
).join("\n");
const src = (id) => `https://scontent.cdninstagram.com/media/${id}.jpg?oh=signed`;
const mp4 = (id) => `https://video.xx.fbcdn.net/o1/v/t16/f2/m84/${id}.mp4?oh=signed&oe=preserve`;
const urls = (photos) => Array.from(photos, (item) => item.srcUrl);
const extract = (img) => [img.src];

function setup(host, data = [], strips = []) {
  const scripts = [{ textContent: JSON.stringify(data) }];
  return runInNewContext(script + "\nCutMetaPhotos", {
    URL, XPhotoSaverUrlUtils, location: new URL(`https://www.${host}/`),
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
      video_versions: id === "video" ? [
        { url: mp4("small"), width: 320, height: 180 },
        { url: mp4("video"), width: 1280, height: 720 },
        { url: "https://example.com/not-meta.mp4", width: 3840, height: 2160 }
      ] : undefined,
      image_versions2: { candidates: [{ url: src(id) + "&stp=s320x320" }, { url: src(id) }] }
    }))
  };
}

test("Meta uses the matching carousel, keeping order and signed originals for mixed media without duplicates", async () => {
  const data = [post("other", "a", "b"), post("target", "1", "video", "2", "1", "3")];
  const element = { closest: () => null };
  for (const [host, path] of [["instagram.com", "/p/target/"], ["threads.net", "/@author/post/target"]]) {
    const api = setup(host, data);
    const group = api.getGroup(element, src("2") + "&stp=s320x320", extract);
    assert.equal(group.count, 4);
    assert.equal(group.pageUrl, `https://www.${host}${path}`);
    assert.deepEqual(urls(await api.collect(group)), [src("1"), mp4("video"), src("2"), src("3")]);
    assert.equal(group.photos[1].kind, "video");
    assert.equal(group.photos[1].poster, src("video"));
    assert.equal(api.getGroup(element, mp4("video"), extract).count, 4);
    assert.equal(api.getVideo({ ...element, tagName: "IMG", src: src("video") }).srcUrl, mp4("video"));
    assert.equal(api.getGroup(element, src("unrelated"), extract), null);
    const unrelatedLink = { closest: () => ({ href: `https://www.${host}/p/different/` }) };
    assert.equal(api.getGroup(unrelatedLink, src("2"), extract), null);
  }
});

test("No batch button for a single photo, ambiguous match, or incomplete post", () => {
  const incomplete = post("broken", "a", "b", "c");
  incomplete.carousel_media[2].image_versions2.candidates = [{ url: "https://unrelated.example/c.jpg" }];
  const api = setup("instagram.com", [
    post("single", "one"), post("first", "shared", "1"), post("second", "shared", "2"), incomplete
  ]);
  for (const id of ["one", "shared", "a"]) assert.equal(api.getGroup({ closest: () => null }, src(id), extract), null);
});

test("Threads includes a direct MP4 among local photos without collecting its poster", async () => {
  const api = setup("threads.com");
  const strip = {
    style: { overflowX: "auto" }, matches: () => false, childElementCount: 4,
    querySelectorAll: () => strip.children,
    querySelector: (key) => key.includes("href") ? new URL("https://www.threads.com/@alex/post/abc/media") : null,
    children: ["a", "b", "video", "c"].map((id) => ({
      querySelector: (key) => {
        if (key === "video") return id === "video" ? {
          tagName: "VIDEO", src: mp4("direct"), poster: src("poster"), closest: () => null,
          querySelector: () => null, matches: () => false
        } : null;
        return { src: src(id), closest: () => null };
      }
    }))
  };
  const group = api.getGroup({ parentElement: strip, closest: () => null }, src("b"), extract);
  assert.equal(group.root, strip);
  assert.equal(group.pageUrl, "https://www.threads.com/@alex/post/abc");
  assert.deepEqual(urls(await api.collect(group)), [src("a"), src("b"), mp4("direct"), src("c")]);
});

function instagram({ blocked = false } = {}) {
  const api = setup("instagram.com");
  let position = 2;
  let rendering = false;
  const slides = ["a", "b", "c", "d", "e", "f"].map((id, i) => ({
    style: { transform: `translateX(${i * 400}px)` }, getBoundingClientRect: () => ({ left: 0 }),
    querySelector: (key) => key === "img" ? { src: src(id), closest: () => null } : null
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

function player({ src = "blob:https://www.instagram.com/local", link, poster, slide } = {}) {
  return {
    tagName: "VIDEO", src, poster,
    closest: (selector) => selector === "li" ? slide : selector.includes("href") && link ? new URL(link) : null,
    querySelector: () => null,
    matches: () => false
  };
}

test("Instagram resolves a blob player against its post, not its soundtrack or another reel", () => {
  const clip = {
    ...post("reelA", "video").carousel_media[0], code: "reelA", pk: "1234567890123456789", product_type: "clips"
  };
  const other = { ...clip, pk: "9876", code: "reelB", video_versions: [{ url: mp4("reelB") }] };
  const api = setup("instagram.com", [other, clip]);
  const reel = player();
  reel.querySelector = (selector) => selector === "source" ? null :
    new URL("https://www.instagram.com/" + (selector.includes(":not") ? "p/reelA/c/22/" : "reels/audio/8765/"));
  const video = api.getVideo(reel);
  assert.equal(video.mediaId, clip.pk);
  assert.equal(video.pageUrl, "https://www.instagram.com/reel/reelA/");
  assert.equal(video.srcUrl, mp4("video"));
  assert.equal(api.getVideo(player()), null);
  assert.equal(api.getVideo(player({ src: "https://not-meta.test/video.mp4" })), null);
  assert.equal(api.getGroup(reel, video.srcUrl, extract), null);
});

test("Instagram matches a blob carousel video by its slide index, retaining Meta HEIC and extensionless photos", async () => {
  const data = post("mixed", "first", "video", "last", "video");
  const heic = src("first").replace(".jpg?", ".heic?stp=dst-jpg&");
  const opaque = src("last").replace(".jpg", "");
  data.carousel_media[0].image_versions2.candidates = [{ url: heic }];
  data.carousel_media[2].image_versions2.candidates = [{ url: opaque }];
  data.carousel_media[3].video_versions = [{ url: mp4("last") }];
  const api = setup("instagram.com", [data]);
  const list = { closest: () => ({ parentElement: { clientWidth: 350 } }) };
  const slide = { parentElement: list, style: { transform: "translateX(1050px)" } };
  const current = player({ link: "https://www.instagram.com/p/mixed/", slide });
  const video = api.getVideo(current);
  assert.equal(video.srcUrl, mp4("last"));
  const group = api.getGroup(current, video.srcUrl, extract);
  assert.deepEqual(urls(await api.collect(group)), [heic, mp4("video"), opaque, mp4("last")]);
  slide.style.transform = "translateX(350px)";
  assert.equal(api.getVideo(current).srcUrl, mp4("video"));
});

test("Threads resolves poster-only players and mixed records arriving after page load", async () => {
  const api = setup("threads.com");
  const pageUrl = "https://www.threads.com/@author/post/mixed";
  const photo = { srcUrl: src(1) };
  const video = { kind: "video", mediaId: "123", srcUrl: mp4("clip"), poster: src("thumb") };
  const poster = { tagName: "IMG", src: src("thumb"), closest: () => null };
  assert.equal(api.getVideo(poster), null);
  api.addRecords([
    { pageUrl: "https://unrelated.test/post/mixed", photos: [photo, video] },
    { pageUrl, photos: [photo, { ...video, srcUrl: "https://evil.test/v.mp4" }] }
  ]);
  assert.equal(api.getVideo(poster), null);
  api.addRecords([{ pageUrl, photos: [photo, video] }]);
  assert.equal(api.getVideo(poster).srcUrl, video.srcUrl);
  assert.equal(api.getVideo(poster).mediaId, "123");
  const group = api.getGroup(poster, video.poster, extract);
  assert.deepEqual(urls(await api.collect(group)), [photo.srcUrl, video.srcUrl]);
  assert.equal(api.getVideo({ ...poster, closest: (sel) => sel.includes("href") ? new URL(pageUrl + "2") : null }), null);
});

test("Reel covers and known unloaded video posters are never passed off as photos", async () => {
  const preview = post("draft", "a", "video");
  preview.carousel_media[1].video_versions = [];
  const api = setup("instagram.com", [preview, post("complete", "a2", "video")]);
  const cover = {
    tagName: "IMG", src: src("profile-cover"),
    closest: (sel) => sel.includes("href") ? new URL("https://www.instagram.com/nasa/reel/absent/") : null
  };
  assert.equal(api.getVideo(cover).kind, "video");
  assert.equal(api.getVideo(cover).srcUrl, "");
  const pending = { ...cover, src: src("video"), closest: () => null };
  const draftApi = setup("instagram.com", [preview]);
  assert.equal(draftApi.getVideo(pending).srcUrl, "");
  assert.equal(draftApi.getGroup(pending, src("a"), extract), null);
  draftApi.addRecords([{ pageUrl: "https://www.instagram.com/p/draft/", photos: [
    { srcUrl: src("a") }, { kind: "video", srcUrl: mp4("loaded"), poster: src("video") }
  ] }]);
  assert.equal(draftApi.getVideo(pending).srcUrl, mp4("loaded"));
});
