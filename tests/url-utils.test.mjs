import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const utils = require("../src/url-utils.js");

assert.equal(utils.formatBytes(0), "0 B");
assert.equal(utils.formatBytes(1023), "1023 B");
assert.equal(utils.formatBytes(1024), "1.0 KB");
assert.equal(utils.formatBytes(1.5 * 1024 ** 2), "1.5 MB");
assert.equal(utils.formatBytes(4 * 1024 ** 3), "4.0 GB");
for (const invalid of [undefined, null, -1, Infinity, "32"]) assert.equal(utils.formatBytes(invalid), "");

{
  const post = "https://bsky.app/profile/bsky.app/post/3n2m24be4e223";
  const cid = "bafkreiau3zyexluy3ri4q4az2fiiagzsmn5x4drfv2pttv7z4bzxd7nopu";
  const thumb = `https://cdn.bsky.app/img/feed_thumbnail/plain/did:plc:z72i7hdynmk6r22z27h6tvur/${cid}`;
  const full = thumb.replace("feed_thumbnail", "feed_fullsize");
  assert.equal(utils.getPlatformFromPageUrl(post), "bsky");
  assert.equal(utils.getPlatformFromPageUrl("https://bsky.app.example/"), "");
  assert.equal(utils.getPostIdFromPageUrl(post), "3n2m24be4e223");
  for (const src of [thumb, full, thumb + "@jpeg", full + "@webp?test=1", full + "@jpeg"]) {
    assert.deepEqual(utils.normalizeMediaImageUrl(src, post), {
      url: full + "@jpeg", platform: "bsky", mediaId: cid, extension: "jpg"
    });
    assert.equal(utils.getMediaKey(src), `bsky:${cid}`);
  }
  for (const src of [
    thumb.replace("feed_thumbnail", "avatar"), thumb.replace("feed_thumbnail", "banner"),
    thumb.replace("https:", "http:"), thumb.replace("cdn.bsky.app", "cdn.bsky.app.example"),
    thumb.replace("//cdn", "//user@cdn"), thumb.replace(".app/", ".app:8443/"), full + "/other"
  ]) {
    assert.throws(() => utils.normalizeMediaImageUrl(src, post));
    assert.equal(utils.getMediaKey(src), "");
  }
}

{
  const normalized = utils.normalizeTwitterImageUrl("https://pbs.twimg.com/media/Gabc123?format=jpg&name=small");
  assert.equal(normalized.url, "https://pbs.twimg.com/media/Gabc123?format=jpg&name=orig");
  assert.equal(normalized.mediaId, "Gabc123");
  assert.equal(normalized.extension, "jpg");
}

{
  const input = "https://scontent-lax3-2.cdninstagram.com/v/t51.2885-15/12345_n.jpg?stp=dst-jpg&_nc_sid=abc";
  const normalized = utils.normalizeMediaImageUrl(input, "https://www.threads.com/@annie_scor/post/DbEzD7REzHW/media");
  assert.equal(normalized.url, input);
  assert.equal(normalized.platform, "threads");
  assert.equal(normalized.mediaId, "12345_n");
  assert.equal(normalized.extension, "jpg");
}

{
  const input = "https://scontent.cdninstagram.com/v/t51.2885-15/98765_n.webp?sig=keep-me";
  const normalized = utils.normalizeMediaImageUrl(input, "https://www.instagram.com/p/Codex_123/");
  assert.equal(normalized.url, input);
  assert.equal(normalized.platform, "instagram");
  assert.equal(normalized.extension, "webp");
}

{
  const normalized = utils.normalizeMediaImageUrl(
    "https://scontent.xx.fbcdn.net/v/t1.0-9/photo.jpg?token=signed",
    "https://www.threads.net/@user/post/OldDomain123"
  );
  assert.equal(normalized.platform, "threads");
  assert.equal(normalized.url, "https://scontent.xx.fbcdn.net/v/t1.0-9/photo.jpg?token=signed");
}

{
  const normalized = utils.normalizeTwitterImageUrl("https://pbs.twimg.com/media/Gabc123.png?name=large");
  assert.equal(normalized.url, "https://pbs.twimg.com/media/Gabc123.png?name=orig&format=png");
  assert.equal(normalized.mediaId, "Gabc123");
  assert.equal(normalized.extension, "png");
}

{
  const base = "https://scontent-nrt6-1.cdninstagram.com/v/t51.82787-15/photo.heic";
  const original = `${base}?stp=dst-jpg_e35_tt6&oh=signed-original`;
  const small720 = `${base}?stp=dst-jpg_e35_s720x720_tt6&oh=signed-720`;
  const small640 = `${base}?stp=dst-jpg_e35_s640x640_tt6&oh=signed-640`;
  const small480 = `${base}?stp=cp6_dst-jpg_e35_p480x480_tt6&oh=signed-480`;

  assert.deepEqual(
    utils.sortMediaImageUrlsByQuality([small480, small640, original, small720]),
    [original, small720, small640, small480]
  );
  assert.equal(utils.getMediaImageQualityScore(original), 1_000_000_000);
  assert.equal(utils.getMediaImageQualityScore(small720), 720 * 720);
  assert.match(utils.sortMediaImageUrlsByQuality([small640, original])[0], /oh=signed-original/);
}

assert.equal(
  utils.getPostIdFromPageUrl("https://www.threads.com/@annie_scor/post/DbEzD7REzHW/media"),
  "DbEzD7REzHW"
);
assert.equal(utils.getPostIdFromPageUrl("https://www.instagram.com/p/Codex_123/"), "Codex_123");
assert.equal(utils.getPostIdFromPageUrl("https://www.instagram.com/reel/Reel-456/"), "Reel-456");

{
  assert.equal(
    utils.getStatusIdFromPageUrl("https://x.com/ColorfulToilet/status/2064529372120519142/photo/1"),
    "2064529372120519142"
  );
}

{
  assert.equal(
    utils.makeImageFilename({ statusId: "2064529372120519142", mediaId: "Gabc123", extension: "jpg" }),
    "x-2064529372120519142-Gabc123.jpg"
  );
}

{
  assert.equal(
    utils.makeImageFilename({ platform: "threads", statusId: "DbEzD7REzHW", mediaId: "12345_n", extension: "jpg" }),
    "threads-DbEzD7REzHW-12345_n.jpg"
  );
}

assert.throws(() => utils.normalizeTwitterImageUrl("https://example.com/image.jpg"));
assert.throws(() => utils.normalizeMediaImageUrl("https://cdninstagram.com.evil.example/image.jpg"));

assert.equal(utils.getMediaKey("https://pbs.twimg.com/media/Gabc123?format=jpg&name=small"), "x:Gabc123");
assert.equal(utils.getMediaKey("https://pbs.twimg.com/media/Gabc123.png?name=orig"), "x:Gabc123");
assert.equal(utils.getMediaKey("https://scontent.cdninstagram.com/v/t51.2885-15/12345_n.jpg?signature=1"), "meta:12345_n");
assert.equal(utils.getMediaKey("https://scontent.fbcdn.net/v/t51.2885-15/s640x640/12345_n.webp?signature=2"), "meta:12345_n");
assert.equal(utils.getMediaKey("https://scontent.fbcdn.net/v/t51.2885-15/s640x640/12346_n.webp?signature=2"), "meta:12346_n");
assert.equal(utils.getMediaKey("https://cdninstagram.com.evil.example/image.jpg"), "");
assert.equal(utils.getMediaKey(undefined), "");
