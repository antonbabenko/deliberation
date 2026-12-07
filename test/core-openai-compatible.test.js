// test/core-openai-compatible.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { makeOpenAICompatibleProvider, MAX_SESSIONS } = require("../core/providers/openai-compatible.js");

const fakeBridge = {
  callOpenRouter: async (/** @type {any} */ { model }) => ({ text: `reply from ${model}` }),
  classifyError: (/** @type {any} */ status) => ({ errorKind: status === 401 ? "auth" : "unknown", retryable: false }),
  buildMessages: (/** @type {any} */ turns) => turns,
  buildInitialTurns: (/** @type {any} */ sys, /** @type {any} */ prompt) => [{ role: "system", text: sys }, { role: "user", text: prompt }],
};

test("OC1: ask returns a success DelegationResult with resolved model + threadId", async () => {
  process.env.FAKE_KEY = "k";
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "deepseek/deepseek-v4-pro", bridge: fakeBridge });
  const r = await p.ask({ prompt: "hi", developerInstructions: "be brief" });
  assert.equal(r.isError, false);
  assert.equal(r.provider, "openrouter");
  assert.equal(r.model, "deepseek/deepseek-v4-pro");
  assert.equal(r.text, "reply from deepseek/deepseek-v4-pro");
  assert.ok(r.threadId);
});

test("OC2: health is false when the api key env is unset", async () => {
  delete process.env.FAKE_KEY;
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY", resolveModel: () => "m", bridge: fakeBridge });
  assert.equal((await p.health()).ok, false);
});

test("OC3: a thrown bridge call becomes a normalized error result", async () => {
  process.env.FAKE_KEY = "k";
  const throwing = { ...fakeBridge, callOpenRouter: async () => { const e = /** @type {any} */ (new Error("nope")); e.status = 401; throw e; } };
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY", resolveModel: () => "m", bridge: throwing });
  const r = await p.ask({ prompt: "x" });
  assert.equal(r.isError, true);
  assert.equal(r.errorKind, "auth");
});

test("OC4: the session map is bounded at MAX_SESSIONS across many fresh calls", async () => {
  process.env.FAKE_KEY = "k";
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: fakeBridge });
  for (let i = 0; i < MAX_SESSIONS + 25; i++) {
    const r = await p.ask({ prompt: `q${i}` }); // each fresh call -> new threadId
    assert.ok(/** @type {any} */ (r).threadId);
  }
  assert.equal(/** @type {any} */ (p).__sessionCount, MAX_SESSIONS);
});

// Regression for the OpenRouter file-blind bug: attached files must be inlined as
// TEXT blocks before the turns are built, or buildMessages string-coerces the raw
// { path } objects to "[object Object]" and the model sees no file contents.
test("OC5: attached files are inlined as text blocks (no [object Object])", async () => {
  process.env.FAKE_KEY = "k";
  let captured = /** @type {any} */ (null);
  const recording = {
    classifyError: fakeBridge.classifyError,
    // Mirror the real bridge: inlineFiles turns { path } objects into text strings.
    inlineFiles: (/** @type {any} */ files) => ({ blocks: files.map((/** @type {any} */ f) => `=== ${f.path} ===\nFILE_BODY_${f.path}`) }),
    buildInitialTurns: (/** @type {any} */ sys, /** @type {any} */ prompt, /** @type {any} */ blocks) =>
      [{ role: "system", text: sys }, { role: "user", text: prompt, inlineBlocks: blocks || [] }],
    // Mirror the real buildMessages join so the [object Object] coercion would surface.
    buildMessages: (/** @type {any} */ turns) => turns.map((/** @type {any} */ t) =>
      (t.role === "user" && Array.isArray(t.inlineBlocks) && t.inlineBlocks.length)
        ? { role: "user", content: [...t.inlineBlocks, t.text].join("\n\n") }
        : { role: t.role, content: t.text }),
    callOpenRouter: async (/** @type {any} */ { messages }) => { captured = messages; return { text: "ok" }; },
  };
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: recording });
  const r = await p.ask({ prompt: "review", files: [{ path: "a.js" }], cwd: "/tmp" });
  assert.equal(r.isError, false);
  const user = captured.find((/** @type {any} */ m) => m.role === "user");
  assert.match(user.content, /FILE_BODY_a\.js/); // real file text reached the payload
  assert.doesNotMatch(user.content, /\[object Object\]/); // the bug is gone
});

test("OC6: a throwing inlineFiles becomes a config error result, not a crash", async () => {
  process.env.FAKE_KEY = "k";
  const throwing = { ...fakeBridge, inlineFiles: () => { throw new Error("per-file cap exceeded"); } };
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: throwing });
  const r = await p.ask({ prompt: "x", files: [{ path: "big.bin" }] });
  assert.equal(r.isError, true);
  assert.equal(r.errorKind, "config");
});

test("OR-fs: capabilities.walksFilesystem is false (OpenRouter cannot walk the repo)", () => {
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "x", apiKeyEnv: "K", resolveModel: () => "m", bridge: {} });
  assert.equal(p.capabilities.walksFilesystem, false);
});

test("OC7: skipped files are reported as fileNotes, never appended to the reply text", async () => {
  process.env.FAKE_KEY = "k";
  const row = { id: "big.bin", path: "big.bin", channel: /** @type {const} */ ("caller"), delivered: false, reason: "skipped (binary)" };
  const withNotes = { ...fakeBridge, inlineFiles: () => ({ blocks: [], notes: ["big.bin: skipped (binary)"], fileDelivery: [row] }) };
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: withNotes });
  const r = /** @type {any} */ (await p.ask({ prompt: "x", files: [{ path: "big.bin" }] }));
  assert.equal(r.isError, false);
  assert.doesNotMatch(r.text, /\[files\]/);
  assert.deepEqual(r.fileNotes, [row]);
  assert.deepEqual(r.fileDelivery, [row]);
});

test("OC8: retain:false writes nothing to the conversation store and returns no threadId", async () => {
  process.env.FAKE_KEY = "k";
  const p = /** @type {any} */ (makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: { ...fakeBridge, inlineFiles: () => ({ blocks: ["=== a ===\nA"], fileDelivery: [] }) } }));
  const before = p.__sessionCount;
  const r = await p.ask({ prompt: "x", retain: false, files: [{ path: "a", text: "A", id: "review:a", channel: "review" }] });
  assert.equal(r.isError, false);
  assert.equal(r.threadId, undefined);
  assert.equal(p.__sessionCount, before);
});

test("OC-timeout-1: opts.timeoutMs is the construction default; req.timeoutMs (a pinned alias) still wins", async () => {
  process.env.FAKE_KEY = "k";
  let seen;
  const capturing = { ...fakeBridge, callOpenRouter: async (/** @type {any} */ a) => { seen = a.timeoutMs; return { text: "ok" }; } };
  const p = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: capturing, timeoutMs: 600000 });
  await p.ask({ prompt: "hi" });
  assert.equal(seen, 600000, "construction default is applied");
  // registry.js pinAlias merges models.<id>.timeout into req.timeoutMs before this runs.
  await p.ask({ prompt: "hi", timeoutMs: 60000 });
  assert.equal(seen, 60000, "a pinned alias timeout wins over the provider default");
});

test("OC-timeout-2: no configured timeout injects undefined so the bridge default applies", async () => {
  process.env.FAKE_KEY = "k";
  let seen = "unset";
  const capturing = { ...fakeBridge, callOpenRouter: async (/** @type {any} */ a) => { seen = a.timeoutMs; return { text: "ok" }; } };
  await makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "m", bridge: capturing }).ask({ prompt: "hi" });
  assert.equal(seen, undefined, "undefined, not 0 - a falsy value would read as no timeout");
});

test("OC-preset-1: makeOpenAICompatibleProvider passes preset and defaults effective model", async () => {
  process.env.FAKE_KEY = "k";
  let captured = /** @type {any} */ (null);
  const recording = {
    ...fakeBridge,
    callOpenRouter: async (/** @type {any} */ args) => { captured = args; return { text: "preset reply" }; },
  };
  const p = makeOpenAICompatibleProvider({
    name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "",
    resolvePreset: () => "cheapest-first",
    bridge: recording,
  });
  const r = await p.ask({ prompt: "hi" });
  assert.equal(r.isError, false);
  assert.equal(r.model, "@preset/cheapest-first");
  assert.equal(captured.preset, "cheapest-first");
  assert.equal(captured.model, "");
});

test("OC-preset-2: request-level preset overrides resolved preset and pairs with explicit model", async () => {
  process.env.FAKE_KEY = "k";
  let captured = /** @type {any} */ (null);
  const recording = {
    ...fakeBridge,
    callOpenRouter: async (/** @type {any} */ args) => { captured = args; return { text: "preset reply" }; },
  };
  const p = makeOpenAICompatibleProvider({
    name: "openrouter", apiBase: "http://x", apiKeyEnv: "FAKE_KEY",
    resolveModel: () => "openai/gpt-4o",
    resolvePreset: () => "default-preset",
    bridge: recording,
  });
  const r = await p.ask({ prompt: "hi", preset: "override-preset" });
  assert.equal(r.isError, false);
  assert.equal(r.model, "openai/gpt-4o");
  assert.equal(captured.preset, "override-preset");
  assert.equal(captured.model, "openai/gpt-4o");
});
