// test/file-roots-problems.test.js
// Regression: an ask-all with cwd A and an absolute file under B gave Codex the file (it reads
// the disk) but silently dropped it for every inline voice (OpenRouter, Bedrock, Grok), whose
// bridge contained paths to [cwd]. Also covers the opt-in problems log that records such drops.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileRoots } = require("../core/file-roots.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const bridge = require("../server/openrouter/index.js");
const { askOne } = require("../core/orchestrate.js");
const { createProblemLogger, createFileLogger } = require("../core/debug-log.js");

function tmp(/** @type {string} */ name) { return fs.mkdtempSync(path.join(os.tmpdir(), name)); }

test("FR1: fileRoots adds each existing absolute path itself and each absolute dir, keeps cwd first, dedups", () => {
  const d = tmp("fr1-"), x = path.join(d, "x.md");
  fs.writeFileSync(x, "x");
  const roots = fileRoots({ cwd: "/work/a", files: [{ path: "rel.md" }, { path: x }, { path: x }, { path: "/no/such/file.md" }, { dir: "/third" }] });
  assert.deepEqual(roots, ["/work/a", x, "/third"]);
});

test("FR2: an inline provider receives an absolute file outside cwd; relative entries stay scoped to cwd", async () => {
  const parent = tmp("fr-parent-");
  const cwd = path.join(parent, "cwd"), other = path.join(parent, "other");
  fs.mkdirSync(cwd); fs.mkdirSync(other);
  fs.writeFileSync(path.join(cwd, "brief.md"), "BRIEF");
  fs.writeFileSync(path.join(other, "doc.md"), "OUTSIDE-DOC");
  // Both targets exist, so a refusal below is containment, not "not found".
  fs.writeFileSync(path.join(parent, "escape.md"), "ESCAPED-PARENT");
  fs.writeFileSync(path.join(other, "secret.md"), "ESCAPED-SIBLING");
  let sent = "";
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", keyOptional: true, resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: async (/** @type {any} */ a) => { sent = JSON.stringify(a.messages); return { text: "ok" }; } } });
  const r = /** @type {any} */ (await p.ask({ prompt: "q", cwd, files: [{ path: "brief.md" }, { path: path.join(other, "doc.md") }, { path: "../escape.md" }, { path: "secret.md" }] }));
  assert.equal(r.isError, false);
  assert.match(sent, /BRIEF/);
  assert.match(sent, /OUTSIDE-DOC/);
  assert.doesNotMatch(sent, /ESCAPED/);
  assert.deepEqual(r.fileNotes.map((/** @type {any} */ n) => n.path), ["../escape.md", "secret.md"]);
});

test("FR2b: the Grok bridge scopes relative entries to relativeRoots", () => {
  const resolve = require("../server/grok/index.js").resolvePathUnderRoots;
  const parent = tmp("fr-grok-");
  const cwd = path.join(parent, "cwd"), other = path.join(parent, "other");
  fs.mkdirSync(cwd); fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "doc.md"), "D");
  fs.writeFileSync(path.join(other, "secret.md"), "S");
  assert.ok(resolve(path.join(other, "doc.md"), [cwd, other], "file", [cwd]));
  assert.throws(() => resolve("secret.md", [cwd, other], "file", [cwd]));
});

test("FR2c: one absolute entry does not widen another; a symlink into its folder is still refused", async () => {
  const parent = tmp("fr-link-");
  const cwd = path.join(parent, "cwd"), a = path.join(parent, "a"), b = path.join(parent, "b");
  for (const d of [cwd, a, b]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(a, "named.md"), "NAMED");
  fs.writeFileSync(path.join(a, "private.md"), "PRIVATE");
  fs.symlinkSync(path.join(a, "private.md"), path.join(b, "link.md"));
  let sent = "";
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", keyOptional: true, resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: async (/** @type {any} */ x) => { sent = JSON.stringify(x.messages); return { text: "ok" }; } } });
  // b/link.md resolves to a/private.md. With folder roots, a/ (the folder of a/named.md) let it
  // through. Now a/named.md is a root only for itself, and the link leaves its own folder.
  const r = /** @type {any} */ (await p.ask({ prompt: "q", cwd, files: [{ path: path.join(a, "named.md") }, { path: path.join(b, "link.md") }] }));
  assert.match(sent, /NAMED/);
  assert.doesNotMatch(sent, /PRIVATE/);
  assert.deepEqual(r.fileNotes.map((/** @type {any} */ n) => n.path), [path.join(b, "link.md")]);
});

test("FR2d: a FIFO outside cwd is skipped, not read", async (t) => {
  if (process.platform === "win32") return t.skip("no mkfifo");
  const dir = tmp("fr-fifo-"), fifo = path.join(dir, "pipe");
  require("node:child_process").execFileSync("mkfifo", [fifo]);
  const { inlineFiles } = bridge;
  const out = inlineFiles([{ path: fifo }], { roots: [tmp("fr-cwd2-"), fifo], relativeRoots: [dir] });
  assert.equal(out.blocks.length, 0);
  assert.equal(out.fileDelivery[0].reason, "skipped (not a regular file)");
});

test("FR2e: the Grok file resolver forwards relativeRoots end to end", async () => {
  const { resolveFiles } = require("../server/grok/index.js");
  const parent = tmp("fr-grokrf-");
  const cwd = path.join(parent, "cwd"), other = path.join(parent, "other");
  fs.mkdirSync(cwd); fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "doc.md"), "DOC");
  fs.writeFileSync(path.join(other, "secret.md"), "SECRET");
  const files = [{ path: path.join(other, "doc.md"), mode: "inline" }, { path: "secret.md", mode: "inline" }];
  const opts = { apiKey: "x", cwd, roots: fileRoots({ cwd, files: /** @type {any} */ (files) }), relativeRoots: [cwd], cacheFile: path.join(parent, "cache.json") };
  let res, err;
  try { res = await resolveFiles(files, opts); } catch (e) { err = e; }
  // The relative sibling must never be attached, whether the bridge skips it or fails the call.
  const text = JSON.stringify(res || {});
  assert.doesNotMatch(text, /SECRET/);
  if (res) assert.match(text, /DOC/);
  else assert.match(String(err && /** @type {any} */ (err).message), /secret\.md/);
});

test("FR4: runtime config keeps debug.problems and soft-degrades bad values", () => {
  const { validateConfig } = require("../server/openrouter/config.js");
  const ok = /** @type {any} */ (validateConfig({ debug: { problems: { enabled: true, path: "/tmp/p.jsonl" } } }));
  const dbg = (ok.resolved || ok).debug;
  assert.deepEqual(dbg.problems, { enabled: true, path: "/tmp/p.jsonl" });
  assert.equal(dbg.enabled, false);
  const bad = /** @type {any} */ (validateConfig({ debug: { problems: { enabled: "yes" } } }));
  assert.equal((bad.resolved || bad).debug.problems.enabled, false);
  assert.ok(JSON.stringify(bad).includes("debug.problems.enabled must be a boolean"));
});

test("FR3: the problems log records undelivered files and provider errors; the metrics log skips them", async () => {
  const dir = tmp("fr-log-");
  const problems = path.join(dir, "nested", "problems.jsonl"), metrics = path.join(dir, "debug.jsonl");
  const pl = createProblemLogger(problems), ml = createFileLogger(metrics);
  const logger = { logEvent(/** @type {any} */ e) { pl.logEvent(e); ml.logEvent(e); } };
  const ok = { name: "openrouter", capabilities: { walksFilesystem: false }, async ask() {
    return { provider: "openrouter", model: "m", text: "t", isError: false, ms: 1, fileNotes: [{ path: "/x/a.md", reason: "skipped (not found under roots)", delivered: false }] };
  } };
  const bad = { name: "grok", capabilities: { walksFilesystem: false }, async ask() {
    return { provider: "grok", model: "g", isError: true, errorKind: "auth", retryable: false, message: "x".repeat(900), ms: 1 };
  } };
  await askOne(/** @type {any} */ (ok), { prompt: "q" }, { logger, tool: "ask-all" });
  await askOne(/** @type {any} */ (bad), { prompt: "q" }, { logger, tool: "ask-all" });
  const rows = fs.readFileSync(problems, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].kind, rows[0].path, rows[0].reason, rows[0].tool], ["file_not_delivered", "/x/a.md", "skipped (not found under roots)", "ask-all"]);
  assert.equal(rows[1].kind, "provider_error");
  assert.equal(rows[1].errorKind, "auth");
  // No provider error text reaches disk (Codex echoes the prompt on stderr).
  assert.ok(!("message" in rows[1]));
  assert.ok(!fs.readFileSync(problems, "utf8").includes("xxxxxxxx"));
  if (process.platform !== "win32") assert.equal(fs.statSync(problems).mode & 0o777, 0o600);
  assert.ok(!("text" in rows[0]) && !("prompt" in rows[0]));
  const m = fs.readFileSync(metrics, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(m.every((e) => e.event === "provider_result"));
});

test("FR5: an existing world-readable problems log is tightened to 0600", (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes");
  const file = path.join(tmp("fr-mode-"), "p.jsonl");
  fs.writeFileSync(file, "", { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  createProblemLogger(file).logEvent({ event: "problem", at: 1, kind: "provider_error", errorKind: "auth" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
