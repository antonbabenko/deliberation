// test/mcp-consensus-step-files.test.js - consensus-step `files` (files under review).
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildServer } = require("../server/mcp/index.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { makeGrokProvider } = require("../core/providers/grok.js");
const orBridge = require("../server/openrouter/index.js");
const { inlineFiles } = require("../server/openrouter/files.js");
const grokBridge = require("../server/grok/index.js");

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delib-csf-")));
const APPROVE = "**Verdict**: APPROVE";

/** A repo with two review files. */
function repo() {
  const root = tmp();
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, "docs", "plan.md"), "PLAN BODY v1");
  fs.writeFileSync(path.join(root, "notes.txt"), "NOTES BODY");
  return root;
}

/** Walker or blind fake. A blind one reports a delivery row per attached entry (all delivered unless `drop` names an id). */
function fake(name, { walks = false, drop = /** @type {string[]} */ ([]), fail = false, reply = APPROVE } = {}) {
  /** @type {any[]} */ const reqs = [];
  const provider = {
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false, walksFilesystem: walks },
    async health() { return { ok: true }; },
    async ask(/** @type {any} */ req) {
      reqs.push(req);
      if (fail) return { provider: name, model: "m", isError: true, errorKind: "auth", retryable: false, message: "no", ms: 1 };
      const fileDelivery = walks ? undefined : (req.files || []).filter((/** @type {any} */ f) => !drop.includes(f.id)).map((/** @type {any} */ f) => ({ id: f.id || f.path, path: f.path, channel: f.channel || "caller", delivered: true }));
      return { provider: name, model: "m", isError: false, text: reply, ms: 1, ...(fileDelivery ? { fileDelivery } : {}) };
    },
  };
  return { provider, reqs };
}

/** An OpenAI-compatible provider on the real bridge's file inlining; the HTTP call is faked. */
function orProvider(name, { cap = /** @type {any} */ ({}), reply = APPROVE } = {}) {
  /** @type {any[]} */ const sent = [];
  const provider = /** @type {any} */ (makeOpenAICompatibleProvider({
    name, apiBase: "http://x", apiKeyEnv: "", keyOptional: true, resolveModel: (r) => r.model || "m",
    bridge: { ...orBridge, inlineFiles: (/** @type {any} */ f, /** @type {any} */ o) => inlineFiles(f, { ...o, ...cap }), callOpenRouter: async (/** @type {any} */ a) => { sent.push(JSON.stringify(a.messages)); return { text: reply }; } },
  }));
  return { provider, sent };
}

const baseConfig = (/** @type {any} */ extra = {}) => ({ providers: {}, openrouter: { maxFanout: 3, models: [] }, orientation: { enabled: false }, ...extra });

async function step(/** @type {any} */ srv, /** @type {any} */ args) {
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "consensus-step", arguments: args } });
  return JSON.parse(res.result.content[0].text);
}
/** init + record_blind; returns sid. */
async function ready(/** @type {any} */ srv, /** @type {any} */ init) {
  const r = await step(srv, { action: "init", prompt: "review this", ...init });
  assert.ok(r.sessionId, JSON.stringify(r));
  await step(srv, { action: "record_blind", sessionId: r.sessionId, blindVerdict: "APPROVE" });
  return r.sessionId;
}
const FILES = [{ path: "docs/plan.md" }, { path: "notes.txt" }];

test("CSF1: tools/list gives consensus-step its own files schema", async () => {
  const srv = buildServer({ providers: [fake("codex", { walks: true }).provider], getConfig: () => baseConfig() });
  const t = (await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.find((/** @type {any} */ x) => x.name === "consensus-step");
  const files = t.inputSchema.properties.files;
  assert.equal(files.maxItems, 20);
  assert.equal(files.items.additionalProperties, false);
  assert.deepEqual(Object.keys(files.items.properties), ["path"]);
  assert.match(t.inputSchema.properties.cwd.description, /init/);
});

test("CSF2: init rejects bad entries, >20, missing cwd; files on any other action is files-init-only", async () => {
  const root = repo();
  const srv = buildServer({ providers: [fake("codex", { walks: true }).provider], getConfig: () => baseConfig() });
  for (const bad of [[{ dir: "docs" }], [{ path: "notes.txt", headBytes: 5 }], [{ path: "notes.txt", mode: "inline" }], [{ file_id: "x" }], [{ path: "" }]]) {
    assert.equal((await step(srv, { action: "init", prompt: "p", cwd: root, files: bad })).error, "invalid-files", JSON.stringify(bad));
  }
  assert.equal((await step(srv, { action: "init", prompt: "p", cwd: root, files: Array.from({ length: 21 }, () => ({ path: "notes.txt" })) })).error, "invalid-files");
  assert.equal((await step(srv, { action: "init", prompt: "p", files: FILES })).error, "cwd-required");
  const missing = await step(srv, { action: "init", prompt: "p", cwd: root, files: [{ path: "nope.md" }] });
  assert.equal(missing.error, "review-file-invalid");
  assert.equal(missing.path, "nope.md");
  const sid = (await step(srv, { action: "init", prompt: "p", cwd: root, files: FILES })).sessionId;
  for (const action of ["record_blind", "dispatch_peers", "submit_adjudication", "submit_revision"]) {
    assert.equal((await step(srv, { action, sessionId: sid, files: FILES })).error, "files-init-only", action);
  }
});

test("CSF3: blind voices get identical bytes; walkers get none but their prompt lists the paths; sawFiles + fileBlind", async () => {
  const root = repo();
  const walker = fake("codex", { walks: true });
  const grok = fake("grok");
  const glm = orProvider("openrouter");
  const llama = orProvider("ollama");
  const config = baseConfig({ openrouter: { maxFanout: 3, models: [{ alias: "glm", model: "z/glm", consensus: true }, { alias: "llama", provider: "ollama", model: "llama3", consensus: true }] } });
  const srv = buildServer({ providers: [walker.provider, grok.provider, glm.provider, llama.provider], getConfig: () => config });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.status, "await_adjudication", JSON.stringify(dp));
  assert.equal(walker.reqs[0].files, undefined);
  assert.equal(walker.reqs[0].cwd, root, "walkers run in the review root");
  assert.match(walker.reqs[0].prompt, /relative to your working directory \(current on-disk state\):\n- docs\/plan\.md\n- notes\.txt/);
  const blocks = grok.reqs[0].files.filter((/** @type {any} */ f) => f.channel === "review");
  assert.deepEqual(blocks.map((/** @type {any} */ b) => [b.path, b.text]), [[path.join("docs", "plan.md"), "PLAN BODY v1"], ["notes.txt", "NOTES BODY"]]);
  assert.match(grok.reqs[0].prompt, /Files under review are attached below; the attached text is the current content of each path:/);
  for (const sent of [glm.sent, llama.sent]) {
    assert.match(sent[0], /=== docs\/plan\.md ===\\nPLAN BODY v1/);
    assert.match(sent[0], /=== notes\.txt ===\\nNOTES BODY/);
  }
  assert.ok(dp.opinions.every((/** @type {any} */ o) => o.sawFiles === true), JSON.stringify(dp.opinions));
  assert.deepEqual(dp.fileBlind, []);
  assert.equal(glm.provider.__sessionCount, 0, "consensus-step peers keep no conversation");
  assert.equal(llama.provider.__sessionCount, 0);
});

test("CSF4: a blind voice missing one of two review ids is fileBlind; an errored voice is false and not listed", async () => {
  const root = repo();
  const partial = fake("grok", { drop: [`review:notes.txt`] });
  const broken = fake("gemini", { fail: true });
  const walker = fake("codex", { walks: true });
  const srv = buildServer({ providers: [walker.provider, partial.provider, broken.provider], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  const by = Object.fromEntries(dp.opinions.map((/** @type {any} */ o) => [o.source, o]));
  assert.equal(by.grok.sawFiles, false);
  assert.deepEqual(by.grok.fileNotes.map((/** @type {any} */ n) => n.id), ["review:notes.txt"]);
  assert.equal(by.gemini.sawFiles, false);
  assert.equal(by.codex.sawFiles, true);
  assert.deepEqual(dp.fileBlind, ["grok"]);
});

test("CSF5: without review files, walkers are sawFiles true and blind voices false (fileBlind lists them)", async () => {
  const srv = buildServer({ providers: [fake("codex", { walks: true }).provider, fake("grok").provider], getConfig: () => baseConfig() });
  const sid = await ready(srv, {});
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  const by = Object.fromEntries(dp.opinions.map((/** @type {any} */ o) => [o.source, o]));
  assert.equal(by.codex.sawFiles, true);
  assert.equal(by.grok.sawFiles, false);
  assert.deepEqual(dp.fileBlind, ["grok"]);
});

test("CSF6: cwd on dispatch_peers must realpath to the init root", async () => {
  const root = repo();
  const link = path.join(tmp(), "link");
  fs.symlinkSync(root, link);
  const walker = fake("codex", { walks: true });
  const srv = buildServer({ providers: [walker.provider], getConfig: () => baseConfig() });
  const sid = await ready(srv, { cwd: root, files: FILES });
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid, cwd: tmp() })).error, "cwd-mismatch");
  assert.equal(walker.reqs.length, 0);
  const ok = await step(srv, { action: "dispatch_peers", sessionId: sid, cwd: link });
  assert.equal(ok.status, "await_adjudication");
});

test("CSF7: each round re-reads the files; a file swapped to an outside symlink fails the dispatch and sends nothing", async () => {
  const root = repo();
  const grok = fake("grok", { reply: "**Verdict**: REQUEST_CHANGES\n- [scope] more" });
  const srv = buildServer({ providers: [grok.provider], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [{ source: "grok", category: "scope", description: "more", action: "accept" }] });
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v2" });
  fs.writeFileSync(path.join(root, "docs", "plan.md"), "PLAN BODY v2");
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  const dp2 = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp2.round, 2, JSON.stringify(dp2));
  assert.equal(grok.reqs[1].files.find((/** @type {any} */ f) => f.channel === "review").text, "PLAN BODY v2");
  await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "REQUEST_CHANGES", decisions: [] });
  await step(srv, { action: "submit_revision", sessionId: sid, revisedPlan: "v3" });
  const outside = path.join(tmp(), "secret.md");
  fs.writeFileSync(outside, "SECRET");
  fs.unlinkSync(path.join(root, "notes.txt"));
  fs.symlinkSync(outside, path.join(root, "notes.txt"));
  await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE" });
  const dp3 = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp3.error, "review-file-invalid");
  assert.equal(dp3.path, "notes.txt");
  assert.equal(grok.reqs.length, 2, "nothing was sent");
});

test("CSF8: orientation goes after review: a full aggregate drops orientation (sawFiles true); a lower per-file cap drops review (sawFiles false)", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "o".repeat(400));
  const roomy = orProvider("openrouter", { cap: { totalCap: 30 } });
  const config = baseConfig({ orientation: { enabled: true }, openrouter: { maxFanout: 3, models: [{ alias: "glm", model: "z/glm", consensus: true }] } });
  let srv = buildServer({ providers: [roomy.provider], getConfig: () => config });
  let sid = await ready(srv, { cwd: root, files: FILES });
  let dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.opinions[0].sawFiles, true, JSON.stringify(dp));
  assert.doesNotMatch(roomy.sent[0], /ooooo/);
  const tight = orProvider("openrouter", { cap: { perFileCap: 5 } });
  srv = buildServer({ providers: [tight.provider], getConfig: () => config });
  sid = await ready(srv, { cwd: root, files: FILES });
  dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.opinions[0].sawFiles, false);
  assert.deepEqual(dp.fileBlind, ["openrouter:glm"]);
  assert.equal(dp.opinions[0].fileNotes.length, 2);
});

test("CSF9: Grok gets review text inline with no upload; an unreadable orientation file is a skip, not an error", { skip: process.getuid && process.getuid() === 0 }, async () => {
  const root = repo();
  const agents = path.join(root, "AGENTS.md");
  fs.writeFileSync(agents, "orientation");
  fs.chmodSync(agents, 0o000);
  let fetches = 0;
  /** @type {any[]} */ const seen = [];
  const grok = makeGrokProvider({ bridge: { ...grokBridge, runWithFiles: async (/** @type {any} */ a) => {
    const r = await grokBridge.resolveFiles(a.files, { apiKey: "k", roots: [a.cwd], cwd: a.cwd, fetchImpl: async () => { fetches += 1; return { ok: true, text: async () => "{}" }; } });
    seen.push(r.refs);
    return { text: APPROVE, fileDelivery: r.fileDelivery };
  } } });
  // Without a key the Grok provider is skipped before dispatch (no-providers), as on CI.
  const savedKey = process.env.XAI_API_KEY;
  process.env.XAI_API_KEY = "k";
  try {
    const srv = buildServer({ providers: [grok], getConfig: () => baseConfig({ orientation: { enabled: true } }) });
    const sid = await ready(srv, { cwd: root, files: FILES });
    const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
    assert.ok(dp.opinions, JSON.stringify(dp));
    assert.equal(dp.opinions[0].isError, false, JSON.stringify(dp));
    assert.equal(dp.opinions[0].sawFiles, true);
    assert.equal(fetches, 0);
    assert.deepEqual(seen[0].map((/** @type {any} */ r) => r.inline_text), ["PLAN BODY v1", "NOTES BODY"]);
  } finally {
    fs.chmodSync(agents, 0o600);
    if (savedKey === undefined) delete process.env.XAI_API_KEY; else process.env.XAI_API_KEY = savedKey;
  }
});

test("CSF10: skip notes stay out of the reply text and criticalIssues", async () => {
  const root = repo();
  const glm = orProvider("openrouter", { cap: { perFileCap: 5 }, reply: "Fine.\n**Verdict**: APPROVE" });
  const srv = buildServer({ providers: [glm.provider], getConfig: () => baseConfig({ openrouter: { maxFanout: 3, models: [{ alias: "glm", model: "z/glm", consensus: true }] } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.opinions[0].verdict, "APPROVE");
  assert.deepEqual(dp.opinions[0].criticalIssues, []);
});

test("CSF11: a terminal record stores reviewFiles as metadata; session-revisit never re-attaches them", async () => {
  const root = repo();
  const dir = tmp();
  const walker = fake("codex", { walks: true });
  const grok = fake("grok");
  const srv = buildServer({ providers: [walker.provider, grok.provider], getConfig: () => baseConfig({ sessions: { persist: true } }), sessionsDir: dir });
  const sid = await ready(srv, { cwd: root, files: FILES });
  await step(srv, { action: "dispatch_peers", sessionId: sid });
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(adj.persisted, true);
  const got = await srv.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "session-get", arguments: { sessionId: adj.sessionId } } });
  const rec = JSON.parse(got.result.content[0].text).session;
  assert.deepEqual(rec.reviewFiles, { root, paths: [path.join("docs", "plan.md"), "notes.txt"] });
  assert.equal(rec.files, null);
  const before = grok.reqs.length + walker.reqs.length;
  await srv.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "session-revisit", arguments: { sessionId: adj.sessionId } } });
  const after = [...grok.reqs, ...walker.reqs].slice(before);
  assert.ok(after.length > 0, "revisit dispatched");
  for (const r of [...grok.reqs.slice(1), ...walker.reqs.slice(1)]) {
    assert.ok(!(r.files || []).some((/** @type {any} */ f) => f.channel === "review"));
    assert.doesNotMatch(r.prompt, /Files under review/);
  }
});

test("CSF12: ask-one / ask-openrouter / ask-grok expose undelivered rows as fileNotes, incl. {dir} children and an empty dir", async () => {
  const root = repo();
  fs.mkdirSync(path.join(root, "empty"));
  fs.writeFileSync(path.join(root, "docs", "blob.bin"), Buffer.from([0, 1, 2]));
  const glm = orProvider("openrouter");
  const grok = makeGrokProvider({ bridge: { ...grokBridge, runWithFiles: async (/** @type {any} */ a) => {
    const r = await grokBridge.resolveFiles(a.files, { apiKey: "k", roots: [a.cwd], cwd: a.cwd, fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ id: "file_1" }) }) });
    return { text: "ok", fileDelivery: r.fileDelivery };
  } } });
  process.env.XAI_API_KEY = process.env.XAI_API_KEY || "test";
  const config = baseConfig({ openrouter: { maxFanout: 3, defaultModel: "glm", models: [{ alias: "glm", model: "z/glm" }] } });
  const srv = buildServer({ providers: [glm.provider, grok], getConfig: () => config });
  const files = [{ dir: "docs" }, { dir: "empty" }];
  /** @param {string} name @param {any} extra */
  const call = async (name, extra) => JSON.parse((await srv.handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: { prompt: "p", cwd: root, files, ...extra } } })).result.content[0].text).result;
  for (const r of [await call("ask-openrouter", {}), await call("ask-one", { provider: "openrouter:glm" })]) {
    assert.equal(r.isError, false, JSON.stringify(r));
    assert.doesNotMatch(r.text, /\[files\]/);
    const paths = r.fileNotes.map((/** @type {any} */ n) => n.path).sort();
    assert.deepEqual(paths, [path.join("docs", "blob.bin"), "empty"]);
    assert.ok(r.fileDelivery.some((/** @type {any} */ d) => d.path === path.join("docs", "plan.md") && d.delivered));
  }
  const g = await call("ask-grok", {});
  assert.equal(g.isError, false, JSON.stringify(g));
  assert.deepEqual(g.fileNotes.map((/** @type {any} */ n) => n.path), ["empty"]);
});

test("CSF13: fail closed - a voice with no walksFilesystem flag is not a walker; it gets the bytes and sawFiles comes from delivery rows", async () => {
  const root = repo();
  /** @type {any[]} */ const reqs = [];
  const bare = { name: "grok", async health() { return { ok: true }; }, async ask(/** @type {any} */ req) { reqs.push(req); return { provider: "grok", model: "m", isError: false, text: APPROVE, ms: 1 }; } };
  const srv = buildServer({ providers: [/** @type {any} */ (bare)], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(reqs[0].files.filter((/** @type {any} */ f) => f.channel === "review").length, 2);
  assert.match(reqs[0].prompt, /^Files under review are attached below/);
  assert.equal(dp.opinions[0].sawFiles, false, "no delivery rows -> not seen");
  assert.deepEqual(dp.fileBlind, ["grok"]);
});

test("CSF14: the trailing attachments line is only for standalone tool text; consensus parsing never sees it", async () => {
  const root = repo();
  const glm = orProvider("openrouter", { cap: { perFileCap: 5 }, reply: "**Verdict**: APPROVE" });
  const srv = buildServer({ providers: [glm.provider], getConfig: () => baseConfig({ openrouter: { maxFanout: 3, models: [{ alias: "glm", model: "z/glm", consensus: true }] } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.opinions[0].verdict, "APPROVE");
  assert.deepEqual(dp.opinions[0].criticalIssues, []);
  assert.equal(dp.opinions[0].excerpt, undefined);
});

test("CSF15: two concurrent dispatch_peers -> one fan-out, the second gets dispatch-in-flight, the first's opinions stand", async () => {
  /** @type {(v?:any)=>void} */ let release = () => {};
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const slow = { name: "grok", capabilities: { walksFilesystem: false }, async health() { return { ok: true }; },
    async ask() { calls += 1; await gate; return { provider: "grok", model: "m", isError: false, text: APPROVE, ms: 1 }; } };
  const srv = buildServer({ providers: [/** @type {any} */ (slow)], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const sid = await ready(srv, {});
  const first = step(srv, { action: "dispatch_peers", sessionId: sid });
  await new Promise((r) => setTimeout(r, 20));
  const second = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(second.error, "dispatch-in-flight");
  release();
  const dp = await first;
  assert.equal(dp.status, "await_adjudication");
  assert.equal(calls, 1);
  const adj = await step(srv, { action: "submit_adjudication", sessionId: sid, verdict: "APPROVE", decisions: [] });
  assert.equal(adj.converged, true);
});

test("CSF16: a failed dispatch releases the reservation, so the session stays retryable", async () => {
  const root = repo();
  const grok = fake("grok");
  const srv = buildServer({ providers: [grok.provider], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  fs.renameSync(path.join(root, "notes.txt"), path.join(root, "gone.txt"));
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid })).error, "review-file-invalid");
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid, cwd: tmp() })).error, "cwd-mismatch");
  fs.renameSync(path.join(root, "gone.txt"), path.join(root, "notes.txt"));
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.equal(dp.status, "await_adjudication", JSON.stringify(dp));
  assert.equal(grok.reqs.length, 1);
});

test("CSF17: files: [] on a non-init action is not files-init-only; a non-empty array is", async () => {
  const srv = buildServer({ providers: [fake("codex", { walks: true }).provider], getConfig: () => baseConfig() });
  const sid = (await step(srv, { action: "init", prompt: "p" })).sessionId;
  assert.equal((await step(srv, { action: "record_blind", sessionId: sid, blindVerdict: "APPROVE", files: [] })).status, "await_peers");
  assert.equal((await step(srv, { action: "dispatch_peers", sessionId: sid, files: [{ path: "x" }] })).error, "files-init-only");
});

test("CSF18: a vote that mutated the workspace carries workspaceMutated + a warning, is sawFiles false and in fileBlind", async () => {
  const root = repo();
  const agy = { name: "gemini", capabilities: { walksFilesystem: true }, async health() { return { ok: true }; },
    async ask() { return { provider: "gemini", model: "m", isError: false, text: APPROVE, ms: 1, workspaceMutated: true }; } };
  const walker = fake("codex", { walks: true });
  const srv = buildServer({ providers: [walker.provider, /** @type {any} */ (agy)], getConfig: () => baseConfig() });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  const by = Object.fromEntries(dp.opinions.map((/** @type {any} */ o) => [o.source, o]));
  assert.equal(by.gemini.workspaceMutated, true);
  assert.match(by.gemini.warning, /changed the workspace/);
  assert.equal(by.gemini.sawFiles, false);
  assert.equal(by.gemini.verdict, "APPROVE", "the vote itself is unchanged");
  assert.equal(by.codex.workspaceMutated, undefined);
  assert.deepEqual(dp.fileBlind, ["gemini"]);
});

test("CSF19: the host blindPrompt lists the root and paths with a read instruction (init and next round); no files -> unchanged", async () => {
  const root = repo();
  const srv = buildServer({ providers: [fake("grok", { reply: "**Verdict**: REQUEST_CHANGES\n- [scope] more" }).provider], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const init = await step(srv, { action: "init", prompt: "plan", cwd: root, files: FILES });
  const expected = `Files under review (root: ${root}):\n- ${path.join("docs", "plan.md")}\n- notes.txt\nOpen and read each of these files before you write your blind verdict.\n\n`;
  assert.ok(init.blindPrompt.startsWith(expected), init.blindPrompt);
  await step(srv, { action: "record_blind", sessionId: init.sessionId, blindVerdict: "APPROVE" });
  await step(srv, { action: "dispatch_peers", sessionId: init.sessionId });
  await step(srv, { action: "submit_adjudication", sessionId: init.sessionId, verdict: "REQUEST_CHANGES", decisions: [{ source: "grok", category: "scope", description: "more", action: "accept" }] });
  const rev = await step(srv, { action: "submit_revision", sessionId: init.sessionId, revisedPlan: "plan v2" });
  assert.ok(rev.blindPrompt.startsWith(expected), rev.blindPrompt);
  const plain = await step(srv, { action: "init", prompt: "plan" });
  assert.match(plain.blindPrompt, /^Round 1 of /);
  assert.doesNotMatch(plain.blindPrompt, /Files under review/);
});

test("CSF20: the reply echoes reviewFiles and lists every workspace-mutating voice, errored ones too", async () => {
  const root = repo();
  const broken = { name: "gemini", capabilities: { walksFilesystem: true }, async health() { return { ok: true }; },
    async ask() { return { provider: "gemini", model: "m", isError: true, errorKind: "timeout", retryable: false, message: "slow", ms: 1, workspaceMutated: true }; } };
  const srv = buildServer({ providers: [fake("codex", { walks: true }).provider, /** @type {any} */ (broken)], getConfig: () => baseConfig({ consensus: { quorumFloor: 1 } }) });
  const sid = await ready(srv, { cwd: root, files: FILES });
  const dp = await step(srv, { action: "dispatch_peers", sessionId: sid });
  assert.deepEqual(dp.reviewFiles, [path.join("docs", "plan.md"), "notes.txt"]);
  assert.deepEqual(dp.workspaceMutated, ["gemini"]);
  const g = dp.opinions.find((/** @type {any} */ o) => o.source === "gemini");
  assert.equal(g.isError, true);
  assert.equal(g.workspaceMutated, true);
  assert.match(g.warning, /changed the workspace/);
  assert.deepEqual(dp.fileBlind, [], "fileBlind lists responding voices only");
  const plain = buildServer({ providers: [fake("codex", { walks: true }).provider], getConfig: () => baseConfig() });
  const dp2 = await step(plain, { action: "dispatch_peers", sessionId: await ready(plain, {}) });
  assert.deepEqual(dp2.reviewFiles, []);
  assert.deepEqual(dp2.workspaceMutated, []);
});
