"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const idx = require("../server/grok/index.js");
const { REVIEW_BLOCK } = require("../core/review-files.js");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "grok-rev-"));

test("GR1: review blocks are inlined from memory - no upload, no read - and orientation read failures are recorded skips", async () => {
  const root = tmp();
  let fetches = 0;
  const { refs, fileDelivery } = await idx.resolveFiles([
    { path: "docs/a.md", text: "REVIEW A", id: "review:docs/a.md", channel: "review", [REVIEW_BLOCK]: true },
    { path: path.join(root, "AGENTS.md"), headBytes: 100, mode: "inline", channel: "orientation" },
  ], { apiKey: "k", roots: [root], cwd: root, fetchImpl: async () => { fetches += 1; return { ok: true, text: async () => "{}" }; } });
  assert.equal(fetches, 0);
  assert.deepEqual(refs, [{ inline_text: "REVIEW A", inline_filename: "docs/a.md", sourcePath: null, sourceRoot: null }]);
  assert.deepEqual(fileDelivery[0], { id: "review:docs/a.md", path: "docs/a.md", channel: "review", delivered: true });
  assert.equal(fileDelivery[1].channel, "orientation");
  assert.equal(fileDelivery[1].delivered, false);
});

test("GR2: a caller {path} that cannot be read still throws (today's behaviour)", async () => {
  const root = tmp();
  await assert.rejects(idx.resolveFiles([{ path: "nope.md" }], { apiKey: "k", roots: [root], cwd: root }), /Cannot read file/);
});

test("GR3: a review block over the bridge's inline cap is reported undelivered", async () => {
  const prev = process.env.GROK_INLINE_MAX_BYTES;
  process.env.GROK_INLINE_MAX_BYTES = "4";
  try {
    const { refs, fileDelivery } = await idx.resolveFiles([{ path: "a.md", text: "too long", id: "review:a.md", channel: "review", [REVIEW_BLOCK]: true }], { apiKey: "k", roots: [tmp()] });
    assert.equal(refs.length, 0);
    assert.equal(fileDelivery[0].delivered, false);
    assert.match(fileDelivery[0].reason, /inline cap/);
  } finally {
    if (prev === undefined) delete process.env.GROK_INLINE_MAX_BYTES; else process.env.GROK_INLINE_MAX_BYTES = prev;
  }
});

test("GR4: validateFiles accepts a review block entry", () => {
  assert.equal(idx.validateFiles([{ path: "a.md", text: "x", id: "review:a.md", channel: "review" }]), null);
});
