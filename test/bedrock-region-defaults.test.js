"use strict";
// providers.bedrock.region picks the endpoint region; providers.bedrock.defaults applies
// per-call values to every bedrock model record. Also the doctor's disabled-Codex wording.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { validateConfig } = require("../server/openrouter/config.js");
const { makeRegistry, pinAlias } = require("../core/registry.js");
const { resolveSettings } = require("../core/settings.js");
const { bedrockApiBase } = require("../server/mcp/index.js");
const { runDoctor } = require("../server/mcp/doctor.js");

/** @param {string} name @param {any} [extra] */
const stub = (name, extra = {}) => ({ name, capabilities: {}, health: async () => ({ ok: true }), ask: async () => ({ isError: false, text: "x" }), ...extra });

test("BR1: region is kept only when it is an AWS region code", () => {
  const ok = validateConfig({ version: 1, providers: { bedrock: { region: " eu-west-1 " } } });
  assert.equal(ok.resolved.providers.bedrock.region, "eu-west-1");
  assert.deepEqual(ok.resolved.consensusWarnings, []);
  assert.equal(validateConfig({ version: 1, providers: { bedrock: { region: "us-gov-west-1" } } }).resolved.providers.bedrock.region, "us-gov-west-1");
  for (const bad of ["evil.example.com/x", "EU-WEST-1", "", 7]) {
    const r = validateConfig({ version: 1, providers: { bedrock: { region: bad } } });
    assert.equal(r.ok, true);
    assert.equal(r.resolved.providers.bedrock.region, undefined, String(bad));
    assert.match(r.resolved.consensusWarnings.join("\n"), /providers\.bedrock\.region must be an AWS region code/);
  }
});

test("BR2: endpoint precedence is apiBase, region, AWS_REGION, AWS_DEFAULT_REGION, us-east-1", () => {
  const env = { AWS_REGION: "us-west-2", AWS_DEFAULT_REGION: "ap-south-1" };
  assert.equal(bedrockApiBase({ apiBase: "https://proxy.example/v1", region: "eu-west-1" }, env), "https://proxy.example/v1");
  assert.equal(bedrockApiBase({ region: "eu-west-1" }, env), "https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1");
  assert.equal(bedrockApiBase({}, env), "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1");
  assert.equal(bedrockApiBase(undefined, { AWS_DEFAULT_REGION: "ap-south-1" }), "https://bedrock-runtime.ap-south-1.amazonaws.com/openai/v1");
  assert.equal(bedrockApiBase(undefined, {}), "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1");
  assert.equal(bedrockApiBase(undefined, { AWS_REGION: "evil.example/x", AWS_DEFAULT_REGION: "eu-central-1" }), "https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1", "a bad env region is skipped");
});

test("BR3: defaults map to wire names, drop bad values, and own the timeout below providers.bedrock.timeout", () => {
  const r = validateConfig({ version: 1, providers: {
    defaults: { reasoningEffort: "xhigh", timeout: 1000 },
    bedrock: { defaults: { reasoningEffort: "high", consensusReasoningEffort: "medium", temperature: 0.3, maxTokens: 16384, timeout: 5000 } },
  } });
  assert.deepEqual(r.resolved.providers.bedrock.defaults, { reasoning_effort: "high", consensus_reasoning_effort: "medium", temperature: 0.3, maxTokens: 16384, timeout: 5000 });
  assert.equal(r.resolved.providers.bedrock.timeout, 5000);
  const own = validateConfig({ version: 1, providers: { bedrock: { timeout: 9000, defaults: { timeout: 5000 } } } });
  assert.equal(own.resolved.providers.bedrock.timeout, 9000);
  const shared = validateConfig({ version: 1, providers: { defaults: { reasoningEffort: "xhigh" }, bedrock: { defaults: { temperature: 0 } } } });
  assert.deepEqual(shared.resolved.providers.bedrock.defaults, { temperature: 0 }, "providers.defaults efforts are not inherited");
  const bad = validateConfig({ version: 1, providers: { bedrock: { defaults: { reasoningEffort: "", temperature: "hot", maxTokens: 0, timeout: -1 } } } });
  assert.equal(bad.ok, true);
  assert.deepEqual(bad.resolved.providers.bedrock.defaults, {});
  assert.equal(bad.resolved.consensusWarnings.filter((w) => w.startsWith("providers.bedrock.defaults.")).length, 4);
});

test("BR4: a bedrock record takes its provider's defaults; the record and the caller win", async () => {
  /** @type {any} */ let seen;
  const base = stub("bedrock", { ask: async (/** @type {any} */ req) => { seen = req; return { isError: false, text: "x" }; } });
  const config = { providers: { bedrock: { defaults: { reasoning_effort: "high", consensus_reasoning_effort: "low", temperature: 0.2, maxTokens: 8192 } } } };
  const rec = { alias: "gpt", provider: "bedrock", model: "global.openai.gpt-6.2-sol" };
  await pinAlias(/** @type {any} */ (base), rec, { preset: "cheap", reasoning_effort: "none" }, config).ask({ prompt: "p" });
  assert.deepEqual([seen.reasoningEffort, seen.temperature, seen.maxTokens, seen.preset], ["high", 0.2, 8192, undefined]);
  await pinAlias(/** @type {any} */ (base), rec, {}, config).ask({ prompt: "p", context: "consensus" });
  assert.equal(seen.reasoningEffort, "low");
  await pinAlias(/** @type {any} */ (base), { ...rec, reasoning_effort: "medium", maxTokens: 4096 }, {}, config).ask({ prompt: "p" });
  assert.deepEqual([seen.reasoningEffort, seen.maxTokens], ["medium", 4096]);
  await pinAlias(/** @type {any} */ (base), rec, {}, config).ask({ prompt: "p", reasoningEffort: "low", temperature: 1 });
  assert.deepEqual([seen.reasoningEffort, seen.temperature], ["low", 1]);
  await pinAlias(/** @type {any} */ (base), { alias: "or", provider: "openrouter", model: "a/b" }, {}, config).ask({ prompt: "p" });
  assert.deepEqual([seen.reasoningEffort, seen.maxTokens], [undefined, undefined], "openrouter records ignore bedrock defaults");
});

test("BR5: resolved settings and registry selection carry the defaults from a loaded config", async () => {
  const r = validateConfig({ version: 1, providers: { bedrock: { defaults: { reasoningEffort: "high", maxTokens: 8192 } } },
    models: { gpt: { provider: "bedrock", model: "global.openai.gpt-6.2-sol", consensus: true }, glm: { provider: "bedrock", model: "global.zai.glm-5.4", maxTokens: 2048, consensus: true } } });
  const cfg = r.resolved;
  assert.deepEqual([resolveSettings("bedrock:gpt", cfg).askEffort, resolveSettings("bedrock:gpt", cfg).maxTokens], ["high", 8192]);
  assert.equal(resolveSettings("bedrock:glm", cfg).maxTokens, 2048);
  /** @type {any[]} */ const seen = [];
  const bedrock = stub("bedrock", { ask: async (/** @type {any} */ req) => { seen.push(req); return { isError: false, text: "x" }; } });
  const sel = makeRegistry(/** @type {any} */ ([bedrock])).selectForConsensus({ config: cfg, expert: "" });
  assert.deepEqual(sel.providers.map((p) => p.name), ["bedrock:gpt", "bedrock:glm"]);
  for (const p of sel.providers) await p.ask({ prompt: "p", context: "consensus" });
  assert.deepEqual(seen.map((q) => [q.reasoningEffort, q.maxTokens]), [["high", 8192], ["high", 2048]]);
});

test("BR7: ollama and lmstudio records resolve as before when providers.defaults and bedrock.defaults are set", async () => {
  const cfg = validateConfig({ version: 1, providers: { defaults: { reasoningEffort: "high", consensusReasoningEffort: "low" }, bedrock: { defaults: { reasoningEffort: "max", maxTokens: 9999, temperature: 0.5 } } },
    models: { local: { provider: "ollama", model: "llama", consensus: true }, studio: { provider: "lmstudio", model: "qwen", reasoningEffort: "medium", consensus: true } } }).resolved;
  for (const name of ["ollama:local", "lmstudio:studio"]) {
    const s = resolveSettings(name, cfg);
    assert.equal(s.maxTokens, undefined, name);
    assert.equal(s.temperature, undefined, name);
    assert.notEqual(s.askEffort, "max", name);
  }
  assert.equal(resolveSettings("lmstudio:studio", cfg).askEffort, "medium");
  /** @type {any[]} */ const seen = [];
  const mk = (/** @type {string} */ n) => stub(n, { ask: async (/** @type {any} */ req) => { seen.push(req); return { isError: false, text: "x" }; } });
  const sel = makeRegistry(/** @type {any} */ ([mk("ollama"), mk("lmstudio")])).selectForConsensus({ config: cfg, expert: "" });
  for (const p of sel.providers) await p.ask({ prompt: "p" });
  assert.deepEqual(seen.map((q) => [q.reasoningEffort, q.temperature, q.maxTokens]), [[undefined, undefined, undefined], ["medium", undefined, undefined]]);
});

test("BR6: doctor says a disabled Codex CLI leaves GPT model records on other providers alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "br6-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ version: 1, providers: { codex: { enabled: false } } }));
  const out = await runDoctor({ providers: [stub("codex")], configPath, sessionsDir: path.join(dir, "s"), env: {} });
  const f = out.findings.find((/** @type {any} */ x) => x.check === "provider:codex");
  assert.equal(f.status, "info");
  assert.match(f.message, /^Codex CLI disabled in config/);
  assert.match(f.message, /model records on other providers are not affected/);
});
