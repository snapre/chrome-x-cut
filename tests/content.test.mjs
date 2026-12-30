import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import XPhotoSaverUrlUtils from "../src/url-utils.js";

const script = readFileSync(new URL("../src/content.js", import.meta.url), "utf8");

test("only completed saves on the visible source page share a short success notice", () => {
  const location = new URL("https://x.com/test/status/123");
  const nodes = new Map();
  const timers = new Map();
  const document = {
    addEventListener() {},
    body: { appendChild: (node) => nodes.set(node.id, node) },
    getElementById: (id) => nodes.get(id),
    createElement(tag) {
      assert.equal(tag, "div");
      return { setAttribute() {}, remove() { nodes.delete(this.id); } };
    }
  };
  let receive;
  runInNewContext(script, {
    chrome: { runtime: { onMessage: { addListener(fn) { receive = fn; } } } },
    CutXPhotos: { getPostGroups: () => [] }, XPhotoSaverUrlUtils, document, location,
    MutationObserver: class { observe() {} },
    window: {
      addEventListener() {},
      setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
      clearTimeout: (id) => timers.delete(id)
    }
  });
  const saved = { type: "X_SAVE_RESULT", result: { ok: true }, documentUrl: location.href };
  receive({ ...saved, type: "X_QUEUE_RESULT" });
  receive({ ...saved, result: { ok: false } });
  receive({ ...saved, documentUrl: location.href + "/photo/2" });
  document.hidden = true;
  receive(saved);
  document.hidden = false;
  assert.equal(nodes.size, 0);

  receive(saved);
  const notice = nodes.get("x-photo-saver-success");
  assert.equal(notice.textContent, "已保存");
  receive(saved);
  assert.equal(notice.textContent, "已保存 2 张");
  receive({ ...saved, result: { ok: true, kind: "video" } });
  assert.equal(notice.textContent, "已保存 3 项");
  assert.equal(nodes.size, 1);
  assert.equal(timers.size, 1);
  const [[expire, delay]] = timers;
  assert.equal(delay, 2000);
  expire();
  assert.equal(nodes.size, 0);
  receive(saved);
  assert.equal(nodes.get("x-photo-saver-success").textContent, "已保存");
  receive(saved);
  assert.equal(nodes.get("x-photo-saver-success").textContent, "已保存 2 张");
});
