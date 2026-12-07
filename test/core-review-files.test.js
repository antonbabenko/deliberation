// test/core-review-files.test.js
"use strict";
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const rf = require("../core/review-files.js");

/** A realpath'd temp dir (macOS /var -> /private/var). @returns {string} */
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delib-rf-")));

afterEach(() => { rf.hooks.afterResolve = null; rf.hooks.afterFstat = null; rf.hooks.readSync = null; });

/** @param {any} r @returns {any} */
const asAny = (r) => r;

test("RF1: parseFilesArg accepts only exact {path} entries, at most 20", () => {
  assert.deepEqual(rf.parseFilesArg([{ path: "a.md" }]), { paths: ["a.md"] });
  for (const bad of [{ dir: "x" }, { path: "a", include: ["*"] }, { path: "a", exclude: ["*"] }, { path: "a", excludeReset: true }, { path: "a", headBytes: 1 }, { path: "a", mode: "inline" }, { file_id: "f" }, { file_url: "u" }, { path: "" }, "a.md", null]) {
    assert.equal(asAny(rf.parseFilesArg([bad])).error, "invalid-files", JSON.stringify(bad));
  }
  assert.equal(asAny(rf.parseFilesArg("a.md")).error, "invalid-files");
  assert.equal(asAny(rf.parseFilesArg(Array.from({ length: 21 }, (_, i) => ({ path: `f${i}` })))).error, "invalid-files");
  assert.equal(asAny(rf.parseFilesArg(Array.from({ length: 20 }, (_, i) => ({ path: `f${i}` })))).paths.length, 20);
});

test("RF2: paths resolve against the review root, never process.cwd()", () => {
  const root = tmp();
  const other = tmp();
  fs.writeFileSync(path.join(root, "same.md"), "FROM ROOT");
  fs.writeFileSync(path.join(other, "same.md"), "FROM CWD");
  const prev = process.cwd();
  process.chdir(other);
  try {
    const snap = asAny(rf.snapshotReviewFiles(root, ["same.md"]));
    assert.equal(snap.files[0].text, "FROM ROOT");
    assert.equal(snap.files[0].id, "review:same.md");
  } finally { process.chdir(prev); }
});

test("RF3: escapes are rejected: '..', a sibling dir sharing the root's prefix, a symlink out", () => {
  const parent = tmp();
  const root = path.join(parent, "repo");
  const sibling = path.join(parent, "repo-evil");
  fs.mkdirSync(root);
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, "s.md"), "secret");
  fs.writeFileSync(path.join(parent, "up.md"), "up");
  fs.symlinkSync(path.join(sibling, "s.md"), path.join(root, "link.md"));
  for (const p of ["../up.md", "../repo-evil/s.md", path.join(sibling, "s.md"), "link.md"]) {
    const r = asAny(rf.snapshotReviewFiles(root, [p]));
    assert.equal(r.error, "review-file-invalid", p);
    assert.equal(r.path, p);
  }
});

test("RF4: a FIFO is rejected without blocking", { skip: process.platform === "win32" }, () => {
  const root = tmp();
  execFileSync("mkfifo", [path.join(root, "pipe")]);
  const r = asAny(rf.snapshotReviewFiles(root, ["pipe"]));
  assert.equal(r.error, "review-file-invalid");
  assert.match(r.reason, /regular file/);
});

test("RF5: a swap to an outside symlink between resolve and open is rejected", () => {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(root, "doc.md"), "inside");
  fs.writeFileSync(path.join(outside, "x.md"), "outside");
  rf.hooks.afterResolve = (real) => { fs.unlinkSync(real); fs.symlinkSync(path.join(outside, "x.md"), real); };
  const r = asAny(rf.snapshotReviewFiles(root, ["doc.md"]));
  assert.equal(r.error, "review-file-invalid");
});

test("RF6: growth after fstat is rejected; a short read before EOF still delivers the whole file", () => {
  const root = tmp();
  const f = path.join(root, "doc.md");
  fs.writeFileSync(f, "abc");
  rf.hooks.afterFstat = () => fs.appendFileSync(f, "MORE");
  assert.match(asAny(rf.snapshotReviewFiles(root, ["doc.md"])).reason, /changed during read/);
  rf.hooks.afterFstat = null;
  fs.writeFileSync(f, "hello world");
  rf.hooks.readSync = (fd, buf, off, len) => fs.readSync(fd, buf, off, Math.min(len, 2), null);
  const ok = asAny(rf.snapshotReviewFiles(root, ["doc.md"]));
  assert.equal(ok.files[0].text, "hello world");
  assert.equal(ok.files[0].bytes, 11);
});

test("RF7: per-file cap, total cap, NUL bytes and invalid UTF-8 are rejected", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "big.md"), "x".repeat(rf.PER_FILE_CAP + 1));
  fs.writeFileSync(path.join(root, "edge.md"), "x".repeat(rf.PER_FILE_CAP));
  fs.writeFileSync(path.join(root, "nul.md"), Buffer.from([0x61, 0x00, 0x62]));
  fs.writeFileSync(path.join(root, "bad.md"), Buffer.from([0x61, 0xff, 0xfe]));
  assert.match(asAny(rf.snapshotReviewFiles(root, ["big.md"])).reason, /per-file cap/);
  assert.equal(asAny(rf.snapshotReviewFiles(root, ["edge.md"])).files[0].bytes, rf.PER_FILE_CAP);
  assert.match(asAny(rf.snapshotReviewFiles(root, ["edge.md", "edge.md", "edge.md", "edge.md", "edge.md"])).reason, /total/);
  assert.match(asAny(rf.snapshotReviewFiles(root, ["nul.md"])).reason, /binary/);
  assert.match(asAny(rf.snapshotReviewFiles(root, ["bad.md"])).reason, /binary/);
});

test("RF8: every opened fd is closed, on success and on every failure path", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "ok.md"), "ok");
  fs.writeFileSync(path.join(root, "big.md"), "x".repeat(rf.PER_FILE_CAP + 1));
  fs.writeFileSync(path.join(root, "nul.md"), Buffer.from([0]));
  fs.mkdirSync(path.join(root, "dir"));
  const open = fs.openSync, close = fs.closeSync;
  /** @type {Set<number>} */ const live = new Set();
  asAny(fs).openSync = (/** @type {any[]} */ ...a) => { const fd = asAny(open)(...a); live.add(fd); return fd; };
  asAny(fs).closeSync = (/** @type {number} */ fd) => { live.delete(fd); return close(fd); };
  try {
    for (const p of ["ok.md", "big.md", "nul.md", "dir"]) rf.snapshotReviewFiles(root, [p]);
    rf.hooks.afterFstat = () => { throw new Error("boom"); };
    rf.snapshotReviewFiles(root, ["ok.md"]);
  } finally { asAny(fs).openSync = open; asAny(fs).closeSync = close; }
  assert.equal(live.size, 0);
});

test("RF9: initReviewFiles realpaths the root and stores root-relative paths", () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, "docs", "a.md"), "A");
  const ok = asAny(rf.initReviewFiles(root, ["./docs/../docs/a.md", path.join(root, "docs", "a.md")]));
  assert.equal(ok.root, root);
  assert.deepEqual(ok.paths, [path.join("docs", "a.md")], "duplicates kept once");
  assert.equal(asAny(rf.initReviewFiles(root, ["missing.md"])).error, "review-file-invalid");
});

test("RF10: an absolute path spelled through a symlinked cwd is accepted", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "a.md"), "A");
  const link = path.join(tmp(), "link");
  fs.symlinkSync(root, link);
  const ok = asAny(rf.initReviewFiles(link, [path.join(link, "a.md")]));
  assert.equal(ok.root, root);
  assert.deepEqual(ok.paths, ["a.md"]);
});

test("RF11: control characters are rejected; paths that normalize alike are kept once", () => {
  for (const bad of ["a\nb.md", "a\x00.md", "a\x1f.md", "a\x7f.md"]) assert.equal(asAny(rf.parseFilesArg([{ path: bad }])).error, "invalid-files", JSON.stringify(bad));
  const root = tmp();
  fs.writeFileSync(path.join(root, "a.md"), "A");
  fs.writeFileSync(path.join(root, "b.md"), "B");
  assert.deepEqual(asAny(rf.initReviewFiles(root, ["a.md", "./a.md", path.join(root, "a.md"), "b.md"])).paths, ["a.md", "b.md"]);
});

test("RF12: with a symlinked cwd, an absolute path is accepted through either the link or the real root", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "a.md"), "A");
  fs.writeFileSync(path.join(root, "b.md"), "B");
  const link = path.join(tmp(), "link");
  fs.symlinkSync(root, link);
  const ok = asAny(rf.initReviewFiles(link, [path.join(link, "a.md"), path.join(root, "b.md"), path.join(root, "a.md")]));
  assert.deepEqual(ok.paths, ["a.md", "b.md"]);
});

test("RF13: a path is read as the OS reads it: '..' after a symlink names the file it really names", () => {
  const top = tmp();
  const root = path.join(top, "real");
  fs.mkdirSync(path.join(root, "deep", "dir"), { recursive: true });
  fs.writeFileSync(path.join(root, "a.md"), "TOP");
  fs.writeFileSync(path.join(root, "deep", "a.md"), "DEEP");
  fs.symlinkSync(path.join(root, "deep", "dir"), path.join(root, "sub"));
  const link = path.join(top, "link");
  fs.symlinkSync(root, link);
  for (const p of [path.join(link, "sub") + "/../a.md", "sub/../a.md"]) {
    const ok = asAny(rf.initReviewFiles(link, [p]));
    assert.deepEqual(ok.paths, [path.join("deep", "a.md")], p);
    assert.equal(asAny(rf.snapshotReviewFiles(ok.root, ok.paths)).files[0].text, "DEEP");
  }
});

test("RF14: undeliveredSummary bounds path length and flattens newlines", () => {
  const out = rf.undeliveredSummary([{ path: `${"d/".repeat(2500)}x.md`, reason: "line one\nline two\r\nthree" }]);
  assert.ok(!/[\r\n]/.test(out));
  assert.ok(out.length < 220, String(out.length));
  assert.match(out, /^d\/d\/.*\.\.\..*x\.md \(line one line two three\)$/);
});
