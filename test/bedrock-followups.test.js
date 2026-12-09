"use strict";
// Follow-ups to the Bedrock provider (PR #310) from its consensus review.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bridge = require("../server/openrouter/index.js");
const { parseCompletion } = bridge;
const { validateConfig, isCustomApiBase, DEFAULT_API_BASE } = require("../server/openrouter/config.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { makeRegistry, pinAlias } = require("../core/registry.js");
const { keyFor } = require("../core/result-cache.js");
const { resolveSettings } = require("../core/settings.js");
const { bedrockBridge } = require("../server/mcp/index.js");

/** @param {(body:any)=>any} [answer] */
async function mock(answer = () => ({ choices: [{ message: { content: "ok" } }] })) {
  /** @type {any[]} */ const bodies = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      bodies.push(parsed);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer(parsed)));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/v1`;
  return { server, base, bodies };
}

/** @param {string} name @param {any} [extra] */
const stub = (name, extra = {}) => ({ name, capabilities: {}, health: async () => ({ ok: true }), ask: async (/** @type {any} */ req) => ({ provider: name, text: "x", isError: false, req }), ...extra });

test("BF1: isCustomApiBase treats only a real non-OpenRouter http(s) host as keyless", () => {
  assert.equal(isCustomApiBase("http://127.0.0.1:8000/v1"), true);
  assert.equal(isCustomApiBase("https://vllm.internal.example/v1"), true);
  assert.equal(isCustomApiBase(DEFAULT_API_BASE), false);
  assert.equal(isCustomApiBase("https://OpenRouter.ai./api/v1/"), false);
  assert.equal(isCustomApiBase("http://openrouter.ai../api/v1"), false);
  assert.equal(isCustomApiBase("file:///tmp/x"), false);
  assert.equal(isCustomApiBase("not a url"), false);
  assert.equal(isCustomApiBase(undefined), false);
});

test("BF2: keyOptional keeps a keyless provider healthy; without it the missing key is unhealthy", async () => {
  delete process.env.BF_NO_KEY;
  const mk = (/** @type {boolean} */ keyOptional) => makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://127.0.0.1:1/v1", apiKeyEnv: "BF_NO_KEY", keyOptional, resolveModel: () => "", bridge });
  assert.deepEqual(await mk(true).health(), { ok: true });
  assert.deepEqual(await mk(false).health(), { ok: false, reason: "BF_NO_KEY unset" });
});

test("BF3: openrouter.defaults and a caller preset reach openrouter records only", async () => {
  /** @type {any} */ let seen;
  const base = stub("x", { ask: async (/** @type {any} */ req) => { seen = req; return { isError: false, text: "x" }; } });
  const defaults = { preset: "cheap", reasoning_effort: "none", consensus_reasoning_effort: "none", temperature: 0.1 };
  await pinAlias(/** @type {any} */ (base), { alias: "ergo", provider: "bedrock", model: "global.amazon.ergo-1.0" }, defaults).ask({ prompt: "p", preset: "caller" });
  assert.equal(seen.preset, undefined);
  assert.equal(seen.reasoningEffort, undefined);
  assert.equal(seen.temperature, undefined);
  await pinAlias(/** @type {any} */ (base), { alias: "or", provider: "openrouter", model: "a/b" }, defaults).ask({ prompt: "p" });
  assert.equal(seen.preset, "cheap");
  assert.equal(seen.reasoningEffort, "none");
  assert.equal(seen.temperature, 0.1);
});

test("BF4: down records never take a fan-out slot", () => {
  const registry = makeRegistry(/** @type {any} */ ([stub("bedrock"), stub("ollama")]));
  const run = (/** @type {any[]} */ models) => registry.selectForAskAll({ config: /** @type {any} */ ({ providers: {}, openrouter: { maxFanout: 1, defaults: {}, models } }), expert: "", unhealthy: new Map([["bedrock", "AWS_BEARER_TOKEN_BEDROCK unset"]]) });
  const local = { alias: "local", provider: "ollama", model: "llama3.3:70b" };
  const a = run([{ alias: "ergo", provider: "bedrock", model: "global.amazon.ergo-1.0" }, local]);
  assert.deepEqual(a.providers.map((p) => p.name), ["ollama:local"]);
  assert.deepEqual(a.unavailable, [{ name: "bedrock:ergo", reason: "AWS_BEARER_TOKEN_BEDROCK unset" }]);
  assert.deepEqual(a.omitted, []);
  const b = run([{ alias: "ghost", provider: "lmstudio", model: "m" }, local]);
  assert.deepEqual(b.providers.map((p) => p.name), ["ollama:local"]);
  assert.equal(b.unavailable[0].name, "lmstudio:ghost");
  assert.deepEqual(b.omitted, []);
});

test("BF5: an empty completion is an error; the maxTokens hint appears only on finish_reason length", () => {
  assert.throws(() => parseCompletion({ choices: [{ message: { content: "" }, finish_reason: "length" }] }), (e) => e.code === "parse" && /finish_reason: length/.test(e.message) && /maxTokens/.test(e.message));
  assert.throws(() => parseCompletion({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }), (e) => /finish_reason: stop/.test(e.message) && !/maxTokens/.test(e.message));
  assert.throws(() => parseCompletion({ choices: [{ message: { content: [{ type: "text", text: "  " }] } }] }), /empty assistant content/);
  assert.throws(() => parseCompletion({ choices: [{ message: { content: null } }] }), /no assistant message content/);
  assert.equal(parseCompletion({ choices: [{ message: { content: "  ok  " } }] }), "  ok  ");
});

test("BF6: maxTokens validation rejects only the bad record", () => {
  for (const bad of [0, -1, 1.5]) {
    const { ok, resolved } = validateConfig({ version: 1, models: { good: { provider: "bedrock", model: "m", maxTokens: 16384 }, bad: { provider: "bedrock", model: "m", maxTokens: bad } } });
    assert.equal(ok, true);
    assert.deepEqual(resolved.openrouter.models.map((/** @type {any} */ m) => [m.alias, m.maxTokens]), [["good", 16384]]);
    assert.match(JSON.stringify(resolved.openrouter.invalidModels), /maxTokens must be a positive integer/);
  }
});

test("BF7: maxTokens goes out as max_completion_tokens on Bedrock, max_tokens elsewhere, and not at all when unset", async () => {
  const { server, base, bodies } = await mock();
  try {
    const mk = (/** @type {string} */ name, /** @type {any} */ b) => makeOpenAICompatibleProvider({ name, apiBase: base, apiKeyEnv: "", reasoningParam: "reasoning_effort", resolveModel: (r) => r.model || "", bridge: b });
    await mk("bedrock", bedrockBridge(bridge)).ask({ prompt: "p", model: "global.amazon.ergo-1.0", maxTokens: 16384 });
    await mk("openrouter", bridge).ask({ prompt: "p", model: "a/b", maxTokens: 2048 });
    await mk("bedrock", bedrockBridge(bridge)).ask({ prompt: "p", model: "global.amazon.ergo-1.0" });
    assert.equal(bodies[0].max_completion_tokens, 16384);
    assert.equal("max_tokens" in bodies[0], false);
    assert.equal(bodies[1].max_tokens, 2048);
    assert.equal("max_completion_tokens" in bodies[1], false);
    assert.equal("max_tokens" in bodies[2] || "max_completion_tokens" in bodies[2], false);
  } finally { server.close(); }
});

test("BF8: Bedrock omits effort none on ask and consensus, and keeps the other context's effort", async () => {
  const { server, base, bodies } = await mock();
  try {
    const provider = makeOpenAICompatibleProvider({ name: "bedrock", apiBase: base, apiKeyEnv: "", reasoningParam: "reasoning_effort", resolveModel: (r) => r.model || "", bridge: bedrockBridge(bridge) });
    const ask = (/** @type {any} */ rec, /** @type {string} */ context) => pinAlias(provider, { alias: "ergo", provider: "bedrock", model: "global.amazon.ergo-1.0", ...rec }, {}).ask({ prompt: "p", context });
    await ask({ reasoning_effort: "none" }, "ask");
    await ask({ reasoning_effort: "high", consensus_reasoning_effort: "none" }, "consensus");
    await ask({ reasoning_effort: "none", consensus_reasoning_effort: "high" }, "consensus");
    await ask({ reasoning_effort: "none", consensus_reasoning_effort: "high" }, "ask");
    assert.equal("reasoning_effort" in bodies[0], false);
    assert.equal("reasoning_effort" in bodies[1], false);
    assert.equal(bodies[2].reasoning_effort, "high");
    assert.equal("reasoning_effort" in bodies[3], false);
  } finally { server.close(); }
});

test("BF9: maxTokens is part of the cache key and of resolved settings", () => {
  const req = { prompt: "p", model: "m" };
  assert.notEqual(keyFor("bedrock:ergo", { ...req, maxTokens: 8192 }), keyFor("bedrock:ergo", { ...req, maxTokens: 16384 }));
  const cfg = { openrouter: { models: [{ alias: "ergo", provider: "bedrock", model: "m", maxTokens: 16384 }] }, providers: {} };
  assert.equal(resolveSettings("bedrock:ergo", cfg, {}).maxTokens, 16384);
  assert.equal(resolveSettings("bedrock:ergo", cfg, { maxTokens: 9000 }).maxTokens, 9000);
});

test("BF10: the standalone OpenRouter bridge forwards a record's maxTokens on the first call and on reply", async () => {
  const { server, base, bodies } = await mock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bf10-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { openrouter: { enabled: true, apiBase: base } }, models: { m1: { provider: "openrouter", model: "a/b", maxTokens: 4096 } } }));
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server", "openrouter", "index.js")], { env: { ...process.env, DELIBERATION_CONFIG: file, OPENROUTER_API_KEY: "k" }, stdio: ["pipe", "pipe", "pipe"] });
  let buf = ""; const waiters = new Map();
  child.stdout.on("data", (d) => {
    buf += d.toString(); const lines = buf.split("\n"); buf = lines.pop() || "";
    for (const line of lines) { let m; try { m = JSON.parse(line); } catch { continue; } if (m.id !== undefined && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } }
  });
  const request = (/** @type {any} */ o) => new Promise((r) => { waiters.set(o.id, r); child.stdin.write(JSON.stringify(o) + "\n"); });
  try {
    await request({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const first = /** @type {any} */ (await request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "openrouter", arguments: { prompt: "q", alias: "m1" } } }));
    await request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "openrouter-reply", arguments: { prompt: "q2", threadId: first.result.threadId } } });
    assert.equal(bodies[0].max_tokens, 4096);
    assert.equal(bodies[1].max_tokens, 4096);
  } finally { child.kill(); server.close(); }
});

test("BF11: unified ask-openrouter sends the default record's maxTokens to the provider", async () => {
  const { buildServer } = require("../server/mcp/index.js");
  /** @type {any} */ let seen;
  const openrouter = /** @type {any} */ ({ name: "openrouter", capabilities: { canImplement: false, fileUpload: false, multiTurn: false }, async health() { return { ok: true }; },
    async ask(/** @type {any} */ req) { seen = req; return { provider: "openrouter", model: req.model, text: "ok", isError: false, ms: 1, reasoningEffort: null }; } });
  const r = validateConfig({ version: 1, models: { m1: { provider: "openrouter", model: "a/b", maxTokens: 4096, default: true } } }, { OPENROUTER_API_KEY: "k" });
  assert.equal(r.ok, true, r.error);
  const srv = buildServer({ providers: [openrouter], getConfig: () => r.resolved });
  await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask-openrouter", arguments: { prompt: "q" } } });
  assert.equal(seen.model, "a/b");
  assert.equal(seen.maxTokens, 4096);
});

test("BF12: a keyless custom-apiBase OpenRouter provider passes the health probe and its record is dispatched", async () => {
  const { probeHealth } = require("../server/mcp/index.js");
  delete process.env.BF12_OR_KEY;
  const openrouter = makeOpenAICompatibleProvider({ name: "openrouter", apiBase: "http://127.0.0.1:8000/v1", apiKeyEnv: "BF12_OR_KEY", keyOptional: isCustomApiBase("http://127.0.0.1:8000/v1"), resolveModel: () => "", bridge });
  const { unhealthy } = await probeHealth([openrouter]);
  const registry = makeRegistry(/** @type {any} */ ([openrouter]));
  const sel = registry.selectForAskAll({ config: /** @type {any} */ ({ providers: {}, openrouter: { defaults: {}, models: [{ alias: "vllm", provider: "openrouter", model: "qwen" }] } }), expert: "", unhealthy });
  assert.deepEqual(sel.providers.map((p) => p.name), ["openrouter:vllm"]);
  assert.deepEqual(sel.unavailable, []);
});

test("BF13: through makeRuntime, a keyless custom apiBase is healthy and a call reaches it without a key", async () => {
  const { makeRuntime } = require("../server/mcp/index.js");
  /** @type {any} */ let auth = "unset";
  const { server, base } = await mock((/** @type {any} */ body) => ({ choices: [{ message: { content: `answer from ${body.model}` } }] }));
  server.on("request", (req) => { auth = req.headers.authorization; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bf13-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, providers: { openrouter: { enabled: true, apiBase: base } }, models: { vllm: { provider: "openrouter", model: "qwen" } } }));
  const saved = { cfg: process.env.DELIBERATION_CONFIG, key: process.env.OPENROUTER_API_KEY };
  process.env.DELIBERATION_CONFIG = file;
  delete process.env.OPENROUTER_API_KEY;
  try {
    const rt = makeRuntime();
    const openrouter = rt.providers.find((p) => p.name === "openrouter");
    assert.ok(openrouter);
    assert.deepEqual(await openrouter.health(), { ok: true });
    const res = await openrouter.ask({ prompt: "q", model: "qwen" });
    assert.equal(res.isError, false, res.message);
    assert.equal(res.text, "answer from qwen");
    assert.equal(auth, undefined, "no Authorization header without a key");
  } finally {
    if (saved.cfg === undefined) delete process.env.DELIBERATION_CONFIG; else process.env.DELIBERATION_CONFIG = saved.cfg;
    if (saved.key !== undefined) process.env.OPENROUTER_API_KEY = saved.key;
    server.close();
  }
});

test("BF14: an output limit spent on reasoning is a parse error that keeps the token counts and says how to fix it", async () => {
  const { server, base } = await mock(() => ({ choices: [{ message: { content: "" }, finish_reason: "length" }], usage: { prompt_tokens: 26835, completion_tokens: 65536, total_tokens: 92371 } }));
  try {
    const provider = makeOpenAICompatibleProvider({ name: "bedrock", apiBase: base, apiKeyEnv: "", reasoningParam: "reasoning_effort", resolveModel: (r) => r.model || "", bridge: bedrockBridge(bridge) });
    const r = /** @type {any} */ (await provider.ask({ prompt: "p", model: "global.amazon.ergo-1.0", maxTokens: 65536, reasoningEffort: "high" }));
    assert.equal(r.isError, true);
    assert.equal(r.errorKind, "parse");
    assert.deepEqual(r.usage, { promptTokens: 26835, completionTokens: 65536, totalTokens: 92371 });
    assert.match(r.message, /finish_reason: length/);
    assert.match(r.message, /maxTokens up to the model's maximum, or lower its reasoningEffort/);
  } finally { server.close(); }
});
