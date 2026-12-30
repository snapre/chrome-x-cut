import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import XPhotoSaverUrlUtils from "../src/url-utils.js";

const script = readFileSync(new URL("../src/bsky-photos.js", import.meta.url), "utf8");
const location = new URL("https://bsky.app/");
const postUrl = "https://bsky.app/profile/test.example/post/abc";

function fixture({ expanded = false } = {}) {
  const items = [];
  const document = { querySelectorAll: (selector) => selector.includes("feedItem-") ? [post] : items };
  const api = runInNewContext(script + "\nCutBskyPhotos", { document, location, XPhotoSaverUrlUtils });
  const header = { closest: () => post, querySelector: () => ({}) };
  const post = {
    querySelector: (selector) => selector.includes(":scope") ? { parentElement: header } : new URL(postUrl),
    querySelectorAll: () => items
  };
  const grid = { contains: (item) => item.parentElement === grid };
  function image(cid, { owner = post, viewer = false, card = false } = {}) {
    const size = viewer ? "fullsize" : "thumbnail";
    const img = {
      src: `https://cdn.bsky.app/img/feed_${size}/plain/did:plc:alice/${cid}@jpeg`,
      parentElement: grid,
      contains: (item) => img === item,
      closest(selector) {
        if (selector.includes("feedItem-")) return owner;
        if (selector.includes("contentHider-post")) return expanded ? null : { previousElementSibling: header };
        if (selector.includes("dialog")) return viewer;
        if (selector.includes(":not(")) return card;
        return null;
      }
    };
    items.push(img);
    return img;
  }
  return { grid, header, image, cards: api.getPostGroups, group: (img) => api.getGroup(img, img.src), url: (img) => api.getPageUrl(img, img.src) };
}

test("Bluesky pins each group to its own feed or expanded author row", () => {
  for (const expanded of [false, true]) {
    const { header, image, cards } = fixture({ expanded });
    image("one");
    image("quote", { owner: {} });
    image("card", { card: true });
    assert.equal(cards().length, 0);
    image("two");
    const groups = cards();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].parent, header);
    assert.equal(groups[0].group.count, 2);
    header.querySelector = () => null;
    assert.equal(cards().length, 0);
  }
});

test("Bluesky groups include only distinct photos belonging to the hovered post", () => {
  const { grid, image, group } = fixture();
  const first = image("one");
  image("one");
  image("quote", { owner: {} });
  image("card", { card: true });
  assert.equal(group(first), null);
  const second = image("two");
  const result = group(second);
  assert.equal(result.root, grid);
  assert.deepEqual(Array.from(result.photos, (item) => item.srcUrl), [first.src, second.src]);
  assert.ok(result.photos.every((item) => item.pageUrl === postUrl));
});

test("Bluesky lightbox resolves its feed group by CID only when unambiguous", () => {
  const { image, group, url } = fixture();
  image("one");
  image("two");
  const viewer = image("two", { viewer: true });
  assert.equal(group(viewer).root, viewer);
  assert.equal(group(viewer).photos.length, 2);
  assert.equal(url(viewer), postUrl);
  image("two", { owner: {} });
  assert.equal(group(viewer), null);
});

test("Bluesky associates each blob player with its own watch CID and deduplicates its background cover", () => {
  const { image, cards } = fixture();
  const poster = "https://video.bsky.app/watch/did%3Aplc%3Aabc/bafTest/thumbnail.jpg";
  const cover = Object.assign(image("bg"), { src: "", tagName: "DIV", style: { backgroundImage: 'url("' + poster + '")' } });
  const player = Object.assign(image("clip"), { tagName: "VIDEO", src: "blob:https://bsky.app/random", poster });
  const api = runInNewContext(script + "\nCutBskyPhotos", { location, XPhotoSaverUrlUtils });
  const clip = api.getVideo(player);
  assert.equal(clip.kind, "video");
  assert.equal(clip.pageUrl, postUrl);
  assert.equal(clip.srcUrl, poster.replace("thumbnail.jpg", "playlist.m3u8"));
  assert.equal(api.getVideo(cover).srcUrl, clip.srcUrl);
  assert.equal(cards().length, 0);
  image("still");
  const [{ group }] = cards();
  assert.equal(group.count, 2);
  assert.equal(group.photos[0].kind, "video");
  assert.equal(group.photos[0].srcUrl, clip.srcUrl);
});
