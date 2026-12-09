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
const { scopeFiles, ENTRY_ROOTS } = require("../core/file-roots.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const bridge = require("../server/openrouter/index.js");
const { askOne } = require("../core/orchestrate.js");
const { createProblemLogger, createFileLogger } = require("../core/debug-log.js");

function tmp(/** @type {string} */ name) { return fs.mkdtempSync(path.join(os.tmpdir(), name)); }

/** A provider over the real OpenRouter bridge that records the text it would send. */
function recorder() {
  const out = { sent: "" };
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", keyOptional: true, resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: async (/** @type {any} */ a) => { out.sent = JSON.stringify(a.messages); return { text: "ok" }; } } });
  return { p, out };
}

/** cwd, a, b under one parent. */
function layout(/** @type {string} */ name) {
  const parent = tmp(name);
  const dirs = { parent, cwd: path.join(parent, "cwd"), a: path.join(parent, "a"), b: path.join(parent, "b") };
  for (const d of [dirs.cwd, dirs.a, dirs.b]) fs.mkdirSync(d);
  return dirs;
}

const undelivered = (/** @type {any} */ r) => (r.fileNotes || []).map((/** @type {any} */ n) => n.path);

test("FR1: scopeFiles gives each absolute entry its own roots and leaves relative entries alone", () => {
  const { a } = layout("fr1-");
  const x = path.join(a, "x.md");
  fs.writeFileSync(x, "x");
  const out = /** @type {any[]} */ (scopeFiles(/** @type {any} */ ([{ path: "rel.md" }, { path: x }, { path: a }, { path: "/no/such.md" }, { dir: a }])));
  assert.equal(out[0][ENTRY_ROOTS], undefined);
  assert.deepEqual(out[1][ENTRY_ROOTS], [fs.realpathSync(x)]);
  assert.deepEqual(out[2][ENTRY_ROOTS], [], "a {path} naming a directory gets no root");
  assert.deepEqual(out[3][ENTRY_ROOTS], []);
  assert.deepEqual(out[4][ENTRY_ROOTS], [a]);
  // path wins over dir, as in the bridges: a relative path never inherits the dir's root.
  const both = /** @type {any[]} */ (scopeFiles(/** @type {any} */ ([{ path: "x.md", dir: a }])));
  assert.equal(both[0][ENTRY_ROOTS], undefined);
  // An empty path falls through to dir, as in the bridges' `if (entry.path)`.
  const empty = /** @type {any[]} */ (scopeFiles(/** @type {any} */ ([{ path: "", dir: a }])));
  assert.deepEqual(empty[0][ENTRY_ROOTS], [a]);
});

test("FR1b: a file named ..notes.md outside cwd is delivered", async () => {
  const { cwd, a } = layout("fr1b-");
  fs.writeFileSync(path.join(a, "..notes.md"), "DOTDOT-NOTES");
  const { p, out } = recorder();
  const r = await p.ask({ prompt: "q", cwd, files: [{ path: path.join(a, "..notes.md") }] });
  assert.match(out.sent, /DOTDOT-NOTES/);
  assert.deepEqual(undelivered(r), []);
});

test("FR1c: a link repointed after scoping is refused, not read", () => {
  const { cwd, a, b } = layout("fr1c-");
  fs.writeFileSync(path.join(a, "ok.md"), "OK");
  fs.writeFileSync(path.join(b, "other.md"), "OTHER");
  const link = path.join(a, "link.md");
  fs.symlinkSync(path.join(a, "ok.md"), link);
  const scoped = scopeFiles(/** @type {any} */ ([{ path: link }]));
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(b, "other.md"), link);
  const res = bridge.inlineFiles(scoped, { roots: [cwd] });
  assert.equal(res.blocks.length, 0);
  assert.equal(res.fileDelivery[0].delivered, false);
});

test("FR2: an inline provider receives an absolute file outside cwd; relative entries stay in cwd", async () => {
  const { parent, cwd, a } = layout("fr2-");
  fs.writeFileSync(path.join(cwd, "brief.md"), "BRIEF");
  fs.writeFileSync(path.join(a, "doc.md"), "OUTSIDE-DOC");
  // Both targets exist, so a refusal below is containment, not "not found".
  fs.writeFileSync(path.join(parent, "escape.md"), "ESCAPED-PARENT");
  fs.writeFileSync(path.join(a, "secret.md"), "ESCAPED-SIBLING");
  const { p, out } = recorder();
  const r = await p.ask({ prompt: "q", cwd, files: [{ path: "brief.md" }, { path: path.join(a, "doc.md") }, { path: "../escape.md" }, { path: "secret.md" }] });
  assert.equal(r.isError, false);
  assert.match(out.sent, /BRIEF/);
  assert.match(out.sent, /OUTSIDE-DOC/);
  assert.doesNotMatch(out.sent, /ESCAPED/);
  assert.deepEqual(undelivered(r), ["../escape.md", "secret.md"]);
});

test("FR2c: no entry widens another - a symlink into a named file's folder or a named dir is refused", async () => {
  const { cwd, a, b } = layout("fr2c-");
  fs.writeFileSync(path.join(a, "named.md"), "NAMED");
  fs.writeFileSync(path.join(a, "private.md"), "PRIVATE");
  fs.symlinkSync(path.join(a, "private.md"), path.join(b, "link.md"));
  const { p, out } = recorder();
  // With shared roots, a/ (the folder of a/named.md, or a named dir a/) let b/link.md through.
  const r1 = await p.ask({ prompt: "q", cwd, files: [{ path: path.join(a, "named.md") }, { path: path.join(b, "link.md") }] });
  assert.match(out.sent, /NAMED/);
  assert.doesNotMatch(out.sent, /PRIVATE/);
  assert.deepEqual(undelivered(r1), [path.join(b, "link.md")]);
  const r2 = await p.ask({ prompt: "q", cwd, files: [{ dir: a, include: ["named.md"] }, { path: path.join(b, "link.md") }] });
  assert.doesNotMatch(out.sent, /PRIVATE/);
  assert.deepEqual(undelivered(r2), [path.join(b, "link.md")]);
  // A {path} naming a directory is not a root either.
  const r3 = await p.ask({ prompt: "q", cwd, files: [{ path: a }, { path: path.join(b, "link.md") }] });
  assert.doesNotMatch(out.sent, /PRIVATE/);
  assert.ok(undelivered(r3).includes(path.join(b, "link.md")));
});

test("FR2b: the Grok resolver adds per-entry roots for that entry only", () => {
  const resolve = require("../server/grok/index.js").resolvePathUnderRoots;
  const { cwd, a } = layout("fr2b-");
  fs.writeFileSync(path.join(a, "doc.md"), "D");
  fs.writeFileSync(path.join(a, "secret.md"), "S");
  assert.ok(resolve(path.join(a, "doc.md"), [cwd], "file", [path.join(a, "doc.md")]));
  assert.throws(() => resolve(path.join(a, "secret.md"), [cwd], "file", [path.join(a, "doc.md")]));
  assert.throws(() => resolve("secret.md", [cwd], "file"));
});

test("FR2d: a FIFO outside cwd is skipped, not read", (t) => {
  if (process.platform === "win32") return t.skip("no mkfifo");
  const { cwd, a } = layout("fr2d-");
  const fifo = path.join(a, "pipe");
  require("node:child_process").execFileSync("mkfifo", [fifo]);
  // scopeFiles gives a FIFO no root; even with one forced, the bridge must not read it.
  const out = bridge.inlineFiles([{ path: fifo, [ENTRY_ROOTS]: [fifo] }], { roots: [cwd] });
  assert.equal(out.blocks.length, 0);
  assert.equal(out.fileDelivery[0].reason, "skipped (not a regular file)");
});

test("FR2e: the Grok file resolver honors per-entry roots end to end", async () => {
  const { resolveFiles } = require("../server/grok/index.js");
  const { parent, cwd, a } = layout("fr2e-");
  fs.writeFileSync(path.join(a, "doc.md"), "DOC");
  fs.writeFileSync(path.join(a, "secret.md"), "SECRET");
  const opts = { apiKey: "x", cwd, roots: [cwd], cacheFile: path.join(parent, "cache.json") };
  const ok = await resolveFiles(scopeFiles(/** @type {any} */ ([{ path: path.join(a, "doc.md"), mode: "inline" }])), opts);
  assert.match(JSON.stringify(ok), /DOC/);
  // The doc's root is the doc itself, so the relative sibling resolves only under cwd and fails.
  await assert.rejects(resolveFiles(scopeFiles(/** @type {any} */ ([{ path: path.join(a, "doc.md"), mode: "inline" }, { path: "secret.md", mode: "inline" }])), opts), /secret\.md.*not found/);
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
  const dir = tmp("fr3-");
  const problems = path.join(dir, "nested", "problems.jsonl"), metrics = path.join(dir, "debug.jsonl");
  const pl = createProblemLogger(problems), ml = createFileLogger(metrics);
  const logger = { logEvent(/** @type {any} */ e) { pl.logEvent(e); ml.logEvent(e); } };
  const ok = { name: "openrouter", capabilities: { walksFilesystem: false }, async ask() {
    return { provider: "openrouter", model: "m", text: "t", isError: false, ms: 1, fileNotes: [{ path: "/x/a.md", reason: "skipped (not found under roots)", delivered: false }] };
  } };
  const bad = { name: "grok", capabilities: { walksFilesystem: false }, async ask() {
    return { provider: "grok", model: "g", isError: true, errorKind: "auth", retryable: false, message: "PROMPT-ECHO " + "x".repeat(900), ms: 1 };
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
  assert.ok(!fs.readFileSync(problems, "utf8").includes("PROMPT-ECHO"));
  if (process.platform !== "win32") assert.equal(fs.statSync(problems).mode & 0o777, 0o600);
  assert.ok(!("text" in rows[0]) && !("prompt" in rows[0]));
  const m = fs.readFileSync(metrics, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(m.every((e) => e.event === "provider_result"));
});

test("FR5: an existing or rotated world-readable problems log is tightened before each write", (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes");
  const file = path.join(tmp("fr5-"), "p.jsonl");
  fs.writeFileSync(file, "");
  fs.chmodSync(file, 0o644);
  const log = createProblemLogger(file);
  log.logEvent({ event: "problem", at: 1, kind: "provider_error", errorKind: "auth" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // Rotation: the file is replaced by a permissive one after the first write.
  fs.unlinkSync(file);
  fs.writeFileSync(file, "");
  fs.chmodSync(file, 0o644);
  log.logEvent({ event: "problem", at: 2, kind: "provider_error", errorKind: "auth" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("FR6: a problems log path that is a directory or a FIFO is skipped without blocking or chmod", (t) => {
  if (process.platform === "win32") return t.skip("POSIX only");
  const dir = tmp("fr6-");
  const asDir = path.join(dir, "d");
  fs.mkdirSync(asDir, { mode: 0o755 });
  createProblemLogger(asDir).logEvent({ event: "problem", at: 1, kind: "provider_error" });
  assert.equal(fs.statSync(asDir).mode & 0o777, 0o755);
  const fifo = path.join(dir, "pipe");
  require("node:child_process").execFileSync("mkfifo", ["-m", "644", fifo]);
  createProblemLogger(fifo).logEvent({ event: "problem", at: 1, kind: "provider_error" });
  assert.equal(fs.statSync(fifo).mode & 0o777, 0o644);
});
