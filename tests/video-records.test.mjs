import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import utils from "../src/url-utils.js";

const read = (file) => readFileSync(new URL("../src/" + file + ".js", import.meta.url), "utf8");
const mp4 = "https://video.twimg.com/ext_tw_video/234/pu/vid/1280x720/high.mp4?tag=1";
const playlist = "https://video.twimg.com/ext_tw_video/234/pu/pl/main.m3u8";
const poster = "https://pbs.twimg.com/ext_tw_video_thumb/234/pu/img/poster.jpg";
const meta = "https://scontent.cdninstagram.com/v/clip.mp4?sig=one%20abc~a";

test("keys survive X rendition changes, Bluesky DID escaping and Meta link signatures", () => {
  assert.equal(utils.getMediaKey(mp4), "video:x:234");
  assert.equal(utils.getMediaKey(playlist), utils.getMediaKey(mp4));
  const watch = "https://video.bsky.app/watch/did:plc:abc/baf123/playlist.m3u8";
  assert.equal(utils.getMediaKey(watch), "video:bsky:baf123");
  assert.equal(utils.getMediaKey(watch.replaceAll("did:plc:", "did%3Aplc%3A")), utils.getMediaKey(watch));
  assert.equal(utils.getMediaKey(meta, "123"), utils.getMediaKey(meta.replace("clip", "other"), "123"));
  assert.equal(utils.normalizeVideoUrl(meta + "&bytestart=1&byteend=2", "https://www.threads.com/").url, meta);
  assert.notEqual(utils.getMediaKey(meta), utils.getMediaKey(meta.replace(".mp4", ".jpg")));
  assert.throws(() => utils.normalizeMediaImageUrl(meta, "https://www.instagram.com"));
  for (const invalid of [mp4.replace("https:", "http:"), mp4.replace("video.", "user@video."),
    mp4.replace(".com/", ".com.example/"), meta.replace(".com/", ".com:8443/"), watch.replace("playlist", "segment"),
    "blob:https://x.com/protected", "https://unknown.example/clip.mp4", poster]) {
    assert.throws(() => utils.normalizeVideoUrl(invalid));
  }
  assert.throws(() => utils.normalizeVideoUrl(mp4, "https://bsky.app/"));
});

function harness(url, payload) {
  const location = new URL(url);
  const document = new EventTarget();
  const seen = [];
  const eventData = [];
  document.addEventListener("cut-post-videos", (event) => eventData.push(event.detail));
  const api = runInNewContext(read("meta-video") + "\n" + read("video-records") + "\nCutVideos", {
    document, location, URL, XPhotoSaverUrlUtils: utils,
    CutMetaPhotos: { addRecords: (items) => seen.push(...items) }
  });
  const pending = Promise.resolve({
    url, ok: true, headers: { get: () => undefined },
    clone: () => ({ text: () => Promise.resolve(JSON.stringify(payload)) })
  });
  class Request extends EventTarget {
    send() {
      Object.assign(this, { responseURL: url, response: payload, status: 200, responseType: "json" });
      this.dispatchEvent(new Event("load"));
    }
  }
  const window = { fetch: () => pending };
  class Detail extends Event {
    constructor(name, { detail }) { super(name); this.detail = detail; }
  }
  runInNewContext(read("page-video"), { window, location, document, URL, CustomEvent: Detail, XMLHttpRequest: Request });
  return { api, window, pending, xhr: new Request(), seen, eventData };
}

test("X response observer keeps the original fetch, preferred MP4 and 1-based mixed position only", async () => {
  const payload = { data: { tweet: { rest_id: "321", legacy: {
    full_text: "do-not-forward", extended_entities: { media: [{ type: "photo" },
      { id_str: "234", media_url_https: poster, video_info: { variants: [
        { content_type: "application/x-mpegURL", url: playlist },
        { content_type: "video/mp4", bitrate: 300, url: mp4 },
        { content_type: "video/mp4", bitrate: 50, url: mp4.replace("high", "low") }
      ] } }] }
  } } } };
  const { api, window, pending, eventData } = harness("https://x.com/i/api/graphql/hash/TweetDetail", payload);
  assert.equal(window.fetch(), pending);
  await new Promise((resolve) => setImmediate(resolve));
  const [clip] = api.getPostVideos("321");
  assert.equal(clip.srcUrl, mp4);
  assert.equal(clip.index, 2);
  assert.equal(api.getVideoByPoster(poster), clip);
  assert.equal(api.getPostVideos("456").length, 0);
  assert.doesNotMatch(eventData[0], /do-not-forward/);
  const other = harness("https://x.com/i/api/graphql/hash/Other", payload);
  other.xhr.send();
  assert.equal(other.eventData.length, 0);
});

test("Threads SPA responses resolve the clip in a carousel without publishing captions", () => {
  const image = { url: meta.replace(".mp4", ".jpg") };
  const payload = { items: [{ code: "Post_12", user: { username: "demo" }, caption: "do-not-forward", carousel_media: [
    { media_type: 1, image_versions2: { candidates: [image] } },
    { media_type: 2, pk: "media2", video_versions: [{ url: meta }] }
  ] }] };
  const { xhr, seen, eventData } = harness("https://www.threads.com/api/graphql", payload);
  xhr.send();
  assert.equal(seen[0].pageUrl, "https://www.threads.com/@demo/post/Post_12");
  assert.equal(seen[0].photos[0].srcUrl, image.url);
  assert.equal(seen[0].photos[1].kind, "video");
  assert.equal(seen[0].photos[1].srcUrl, meta);
  assert.doesNotMatch(eventData[0], /do-not-forward/);
});
