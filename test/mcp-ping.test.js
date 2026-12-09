"use strict";
// The `ping-models` tool: one tiny real call to every model in ask-all or consensus.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildServer } = require("../server/mcp/index.js");
const { validateConfig } = require("../server/openrouter/config.js");
const { PING_PROMPT } = require("../server/mcp/ping.js");

/**
 * @param {string} name
 * @param {any[]} calls
 * @param {{health?: any, answer?: (req: any) => any}} [opts]
 */
function fake(name, calls, opts = {}) {
  return {
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: false },
    async health() { return opts.health || { ok: true }; },
    async ask(/** @type {any} */ req) {
      calls.push({ name, req });
      if (opts.answer) return { provider: name, ms: 5, ...opts.answer(req) };
      return { provider: name, model: req.model || `${name}-model`, isError: false, text: "pong", ms: 5, reasoningEffort: req.reasoningEffort ?? null, usage: { promptTokens: 12, completionTokens: 3 } };
    },
  };
}

/** @param {any} srv */
async function ping(srv) {
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping-models", arguments: {} } });
  return JSON.parse(res.result.content[0].text);
}

const RAW = {
  version: 1,
  routing: { maxFanout: 1 },
  providers: { codex: { enabled: false }, gemini: { enabled: false }, openrouter: { enabled: true }, bedrock: { timeout: 7000, defaults: { reasoningEffort: "high", maxTokens: 8192 } } },
  models: {
    a: { provider: "openrouter", model: "x/a" },
    b: { provider: "openrouter", model: "x/b", experts: ["architect"] },
    c: { provider: "bedrock", model: "global.c", askAll: false, consensus: true },
    off: { provider: "openrouter", model: "x/off", askAll: false, consensus: false },
  },
};

test("PM1: ping-models is listed and marked as calling external providers", async () => {
  const srv = buildServer({ providers: [], getConfig: () => ({}) });
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tool = res.result.tools.find((/** @type {any} */ t) => t.name === "ping-models");
  assert.ok(tool);
  assert.equal(tool.annotations.openWorldHint, true);
  assert.equal(tool.annotations.readOnlyHint, true);
});

test("PM2: every ask-all or consensus model is pinged with its own settings, past the fan-out cap and experts filter", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig(RAW, { OPENROUTER_API_KEY: "k" }).resolved;
  const srv = buildServer({ providers: [fake("grok", calls), fake("openrouter", calls), fake("bedrock", calls)], getConfig: () => cfg });
  const out = await ping(srv);
  assert.deepEqual(out.results.map((/** @type {any} */ r) => r.name).sort(), ["bedrock:c", "grok", "openrouter:a", "openrouter:b"]);
  assert.ok(calls.every((c) => c.req.prompt.includes(PING_PROMPT)));
  const c = out.results.find((/** @type {any} */ r) => r.name === "bedrock:c");
  assert.deepEqual([c.context, c.model, c.reasoningEffort, c.timeoutMs, c.maxTokens, c.ok, c.tokensIn, c.tokensOut, c.pong], ["consensus", "global.c", "high", 7000, 8192, true, 12, 3, true]);
  assert.equal(out.results.find((/** @type {any} */ r) => r.name === "openrouter:a").context, "ask");
  assert.deepEqual(out.summary, { ok: 4, failed: 0, notCalled: 0, unavailable: 0 });
});

test("PM3: errors, unhealthy providers and a codex with no login are reported; the login is never started", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ ...RAW, providers: { ...RAW.providers, codex: { enabled: true } } }, { OPENROUTER_API_KEY: "k" }).resolved;
  const srv = buildServer({
    providers: [
      fake("codex", calls, { health: { ok: true, needsLogin: true } }),
      fake("grok", calls, { answer: () => ({ model: "grok-4.6", isError: true, errorKind: "auth", retryable: false, message: "401 ".repeat(200) }) }),
      fake("openrouter", calls),
      fake("bedrock", calls, { health: { ok: false, reason: "AWS_BEARER_TOKEN_BEDROCK unset" } }),
    ],
    getConfig: () => cfg,
  });
  const out = await ping(srv);
  assert.equal(calls.some((c) => c.name === "codex"), false, "codex not called");
  assert.deepEqual(out.unavailable.map((/** @type {any} */ u) => u.name).sort(), ["bedrock:c", "codex"]);
  assert.match(out.unavailable.find((/** @type {any} */ u) => u.name === "bedrock:c").fix, /doctor/, "an unhealthy record gets a fix too");
  assert.match(out.unavailable.find((/** @type {any} */ u) => u.name === "codex").fix, /codex-login/);
  const g = out.results.find((/** @type {any} */ r) => r.name === "grok");
  assert.deepEqual([g.ok, g.errorKind, g.message.length <= 300, g.tokensIn], [false, "auth", true, null]);
  assert.deepEqual(out.summary, { ok: 2, failed: 1, notCalled: 0, unavailable: 2 });
});

test("PM5: a record on a provider that needs a login is reported, not called", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false }, grok: { enabled: false } }, models: { r: { provider: "bedrock", model: "m" } } }, {}).resolved;
  const srv = buildServer({ providers: [fake("bedrock", calls, { health: { ok: true, needsLogin: true } })], getConfig: () => cfg });
  const out = await ping(srv);
  assert.equal(calls.length, 0);
  assert.deepEqual(out.unavailable, [{ name: "bedrock:r", reason: "no login yet", fix: "log this provider in, then ping again" }]);
});

test("PM6: a target whose settings throw is reported config and not called; the others still report", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } }, models: { r: { provider: "bedrock", model: "m" } } }, {}).resolved;
  const bedrock = { ...fake("bedrock", calls), resolveSettings(/** @type {any} */ req) { if (req.context) throw new Error("boom"); return {}; } };
  const srv = buildServer({ providers: [fake("grok", calls), bedrock], getConfig: () => cfg });
  const out = await ping(srv);
  const bad = out.results.find((/** @type {any} */ r) => r.name === "bedrock:r");
  assert.deepEqual([bad.ok, bad.errorKind, bad.called], [false, "config", false]);
  assert.equal(calls.some((c) => c.name === "bedrock"), false, "not dispatched");
  assert.equal(out.summary.notCalled, 1);
  assert.equal(out.results.find((/** @type {any} */ r) => r.name === "grok").ok, true);
});

test("PM7: models on one provider are pinged one at a time; providers run in parallel", async () => {
  let active = 0, peak = 0, grokOverlap = false;
  /** @type {any[]} */ const calls = [];
  const slow = (/** @type {string} */ name) => fake(name, calls, { answer: () => ({ model: "m", isError: false, text: "pong" }) });
  const or = { ...slow("openrouter"), async ask(/** @type {any} */ req) {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    return { provider: "openrouter", model: req.model, isError: false, text: "pong", ms: 20 };
  } };
  const grok = { ...slow("grok"), async ask() { await new Promise((r) => setTimeout(r, 10)); grokOverlap = active > 0; return { provider: "grok", model: "g", isError: false, text: "pong", ms: 1 }; } };
  const cfg = validateConfig({ ...RAW, models: { a: RAW.models.a, b: RAW.models.b, d: { provider: "openrouter", model: "x/d" } } }, { OPENROUTER_API_KEY: "k" }).resolved;
  const out = await ping(buildServer({ providers: [grok, or], getConfig: () => cfg }));
  assert.equal(peak, 1, "one openrouter call at a time");
  assert.equal(grokOverlap, true, "grok ran while openrouter was busy");
  assert.deepEqual(out.results.map((/** @type {any} */ r) => r.name), ["grok", "openrouter:a", "openrouter:b", "openrouter:d"], "order kept");
});

test("PM8: records of a disabled provider are not pinged even if they reach the list", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = { providers: { codex: { enabled: false }, gemini: { enabled: false }, grok: { enabled: false }, bedrock: { enabled: false } },
    openrouter: { enabled: false, models: [{ alias: "r", provider: "bedrock", model: "m" }, { alias: "o", provider: "openrouter", model: "x/o" }] } };
  const out = await ping(buildServer({ providers: [fake("bedrock", calls), fake("openrouter", calls)], getConfig: () => cfg }));
  assert.equal(calls.length, 0);
  assert.deepEqual(out.results, []);
});

test("PM9: a login lost after the probe is caught at dispatch; the deadline the call ran under is reported", async () => {
  /** @type {any[]} */ const calls = [];
  let probes = 0;
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } }, models: { r: { provider: "bedrock", model: "m" } } }, {}).resolved;
  const bedrock = { ...fake("bedrock", calls), async health() { probes++; return probes > 1 ? { ok: true, needsLogin: true } : { ok: true }; } };
  const grok = fake("grok", calls, { answer: () => ({ model: "g", isError: true, errorKind: "timeout", retryable: false, message: "timed out" }) });
  const saved = process.env.MCP_TOOL_TIMEOUT;
  process.env.MCP_TOOL_TIMEOUT = "60000";
  try {
    const out = await ping(buildServer({ providers: [grok, bedrock], getConfig: () => cfg }));
    const b = out.results.find((/** @type {any} */ r) => r.name === "bedrock:r");
    assert.deepEqual([b.ok, b.errorKind], [false, "auth"]);
    assert.equal(calls.some((c) => c.name === "bedrock"), false);
    const g = out.results.find((/** @type {any} */ r) => r.name === "grok");
    assert.ok(g.deadlineMs > 0 && g.deadlineMs <= 55000, "the call ran under the remaining host cap");
    assert.ok(g.deadlineMs < g.timeoutMs);
    assert.equal(g.deadlineSource, "host", "the cap, not the model timeout, set the deadline");
  } finally {
    if (saved === undefined) delete process.env.MCP_TOOL_TIMEOUT; else process.env.MCP_TOOL_TIMEOUT = saved;
  }
});

test("PM10: a provider down at dispatch is not called; failed rows keep the configured effort; the configured effort shows on failed rows", async () => {
  /** @type {any[]} */ const calls = [];
  let probes = 0;
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false }, bedrock: { defaults: { reasoningEffort: "high" } } }, models: { r: { provider: "bedrock", model: "m" } } }, {}).resolved;
  const bedrock = { ...fake("bedrock", calls), async health() { probes++; return probes > 1 ? { ok: false, reason: "key revoked" } : { ok: true }; } };
  const grok = fake("grok", calls, { answer: () => ({ model: "g", isError: true, errorKind: "auth", retryable: false, message: "401" }) });
  const out = await ping(buildServer({ providers: [grok, bedrock], getConfig: () => cfg }));
  const b = out.results.find((/** @type {any} */ r) => r.name === "bedrock:r");
  assert.deepEqual([b.ok, b.errorKind, b.message, b.reasoningEffort], [false, "unavailable", "key revoked", "high"]);
  assert.equal(calls.some((c) => c.name === "bedrock"), false);
});

test("PM11: a spent host cap or a cancelled call sends nothing more", async () => {
  const { runPing } = require("../server/mcp/ping.js");
  const { makeRegistry } = require("../core/registry.js");
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } }, models: { a: { provider: "bedrock", model: "m" } } }, {}).resolved;
  const providers = /** @type {any} */ ([fake("grok", calls), fake("bedrock", calls)]);
  const probeHealth = async () => ({ unhealthy: new Map(), needsLogin: new Set() });
  const askOne = async (/** @type {any} */ p, /** @type {any} */ req) => p.ask(req);
  const saved = process.env.MCP_TOOL_TIMEOUT;
  process.env.MCP_TOOL_TIMEOUT = "60000";
  try {
    const spent = await runPing({ registry: makeRegistry(providers), providers, config: cfg, probeHealth, askOne, startedAt: Date.now() - 59000 });
    assert.deepEqual(spent.results.map((/** @type {any} */ r) => r.errorKind), ["skipped", "skipped"]);
    const ac = new AbortController();
    ac.abort();
    const cancelled = await runPing({ registry: makeRegistry(providers), providers, config: cfg, probeHealth, askOne, startedAt: Date.now(), signal: ac.signal });
    assert.deepEqual(cancelled.results.map((/** @type {any} */ r) => r.errorKind), ["cancelled", "cancelled"]);
    assert.equal(calls.length, 0, "nothing billed");
    assert.deepEqual(cancelled.summary, { ok: 0, failed: 0, notCalled: 2, unavailable: 0 });
  } finally {
    if (saved === undefined) delete process.env.MCP_TOOL_TIMEOUT; else process.env.MCP_TOOL_TIMEOUT = saved;
  }
});

test("PM12: notifications/cancelled during a ping aborts the running call and leaves the next model on that provider uncalled", async () => {
  /** @type {any[]} */ const calls = [];
  /** @type {(v?: any) => void} */ let started = () => {};
  const firstStarted = new Promise((r) => { started = r; });
  let sawAbort = false;
  const bedrock = { ...fake("bedrock", calls), async ask(/** @type {any} */ req) {
    calls.push({ name: "bedrock", req });
    started();
    await new Promise((r) => req.signal.addEventListener("abort", r, { once: true }));
    sawAbort = req.signal.aborted;
    return { provider: "bedrock", model: req.model, isError: true, errorKind: "cancelled", retryable: false, message: "aborted", ms: 1 };
  } };
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false }, grok: { enabled: false } }, models: { a: { provider: "bedrock", model: "m1" }, b: { provider: "bedrock", model: "m2" } } }, {}).resolved;
  const srv = buildServer({ providers: [bedrock], getConfig: () => cfg });
  const pending = srv.handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ping-models", arguments: {} } });
  await firstStarted;
  await srv.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
  const out = JSON.parse((await pending).result.content[0].text);
  assert.equal(sawAbort, true, "running call got the abort");
  const a = out.results.find((/** @type {any} */ r) => r.name === "bedrock:a");
  assert.deepEqual([a.errorKind, a.called], ["cancelled", true], "the running call is reported as cancelled and sent");
  assert.equal(out.results.find((/** @type {any} */ r) => r.name === "bedrock:b").called, false, "the queued one was never sent");
  assert.equal(calls.length, 1, "second model never called");
  assert.equal(out.results.find((/** @type {any} */ r) => r.name === "bedrock:b").errorKind, "cancelled");
});

test("PM13: every ping carries noLogin; after a retry the row reports the retry's deadline", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } } }, {}).resolved;
  let n = 0;
  const grok = { ...fake("grok", calls), async ask(/** @type {any} */ req) {
    calls.push({ name: "grok", req });
    n++;
    if (n === 1) { await new Promise((r) => setTimeout(r, 1200)); return { provider: "grok", model: "g", isError: true, errorKind: "network", retryable: true, message: "reset", ms: 1200 }; }
    return { provider: "grok", model: "g", isError: true, errorKind: "timeout", retryable: false, message: "timed out", ms: 5 };
  } };
  const saved = process.env.MCP_TOOL_TIMEOUT;
  process.env.MCP_TOOL_TIMEOUT = "60000";
  try {
    const out = await ping(buildServer({ providers: [grok], getConfig: () => cfg }));
    assert.ok(calls.every((c) => c.req.noLogin === true), "noLogin on every call");
    assert.equal(calls.length, 2, "transient error retried once");
    assert.ok(out.results[0].deadlineMs <= 55000 - 1200, "the deadline is the retry's, not the first attempt's");
  } finally {
    if (saved === undefined) delete process.env.MCP_TOOL_TIMEOUT; else process.env.MCP_TOOL_TIMEOUT = saved;
  }
});

test("PM14: without a host cap the model's own timeout is the deadline source; a cancel beats a throwing resolver", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } } }, {}).resolved;
  const grok = fake("grok", calls, { answer: () => ({ model: "g", isError: true, errorKind: "timeout", retryable: false, message: "t" }) });
  const saved = process.env.MCP_TOOL_TIMEOUT;
  delete process.env.MCP_TOOL_TIMEOUT;
  try {
    const out = await ping(buildServer({ providers: [grok], getConfig: () => cfg }));
    assert.equal(out.results[0].deadlineSource, "own", "a few ms of clock drift is not the host cap");
  } finally {
    if (saved !== undefined) process.env.MCP_TOOL_TIMEOUT = saved;
  }
  const { runPing } = require("../server/mcp/ping.js");
  const { makeRegistry } = require("../core/registry.js");
  let resolved = 0;
  const thrower = { ...fake("grok", calls), resolveSettings() { resolved++; throw new Error("boom"); } };
  const ac = new AbortController();
  ac.abort();
  const res = await runPing({ registry: makeRegistry(/** @type {any} */ ([thrower])), providers: /** @type {any} */ ([thrower]), config: cfg, probeHealth: async () => ({ unhealthy: new Map(), needsLogin: new Set() }), askOne: async () => { throw new Error("must not be called"); }, startedAt: Date.now(), signal: ac.signal });
  assert.equal(res.results[0].errorKind, "cancelled");
  assert.equal(resolved, 0, "a cancelled queued model does no work, not even settings resolution");
});

test("PM15: a health re-check that throws reports called: false", async () => {
  /** @type {any[]} */ const calls = [];
  let probes = 0;
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } } }, {}).resolved;
  const grok = { ...fake("grok", calls), async health() { if (++probes > 1) { await new Promise((r) => setTimeout(r, 5)); throw new Error("probe failed"); } return { ok: true }; } };
  const out = await ping(buildServer({ providers: [grok], getConfig: () => cfg }));
  assert.deepEqual([out.results[0].ok, out.results[0].called, out.results[0].errorKind], [false, false, "unknown"]);
  assert.equal(calls.length, 0);
});

test("PM16: a dispatched call that throws after a cancel or a spent cap keeps called: true and is never labelled not-called", async () => {
  const { runPing } = require("../server/mcp/ping.js");
  const { makeRegistry } = require("../core/registry.js");
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } } }, {}).resolved;
  const grok = fake("grok", []);
  const providers = /** @type {any} */ ([grok]);
  const probeHealth = async () => ({ unhealthy: new Map(), needsLogin: new Set() });
  const ac = new AbortController();
  const afterCancel = await runPing({ registry: makeRegistry(providers), providers, config: cfg, probeHealth, startedAt: Date.now(), signal: ac.signal,
    askOne: async () => { ac.abort(); throw new Error("socket closed"); } });
  const c = afterCancel.results[0];
  assert.deepEqual([c.called, c.errorKind], [true, "cancelled"]);
  assert.match(c.message, /may still be billed/);
  assert.match(c.message, /socket closed/, "the original error text is kept");
  const ac2 = new AbortController();
  const own = await runPing({ registry: makeRegistry(providers), providers, config: cfg, probeHealth, startedAt: Date.now(), signal: ac2.signal,
    askOne: async () => { ac2.abort(); return { provider: "grok", model: "g", isError: true, errorKind: "unknown", retryable: false, message: "provider said no", ms: 3 }; } });
  assert.deepEqual([own.results[0].errorKind, own.results[0].message], ["unknown", "provider said no"], "a returned provider error is not relabelled");
  const saved = process.env.MCP_TOOL_TIMEOUT;
  process.env.MCP_TOOL_TIMEOUT = "60000";
  try {
    const start = Date.now() - 50000;
    const afterCap = await runPing({ registry: makeRegistry(providers), providers, config: cfg, probeHealth, startedAt: start,
      askOne: async () => { await new Promise((r) => setTimeout(r, 4500)); throw new Error("socket closed"); } });
    const k = afterCap.results[0];
    assert.deepEqual([k.called, k.errorKind], [true, "unknown"], "a sent call is not relabelled skipped");
    assert.doesNotMatch(k.message, /not called/);
  } finally {
    if (saved === undefined) delete process.env.MCP_TOOL_TIMEOUT; else process.env.MCP_TOOL_TIMEOUT = saved;
  }
});

test("PM17: long replies are cut by code point, never mid-emoji", async () => {
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } } }, {}).resolved;
  const grok = fake("grok", [], { answer: () => ({ model: "g", isError: false, text: "\u{1F600}".repeat(100) }) });
  const out = await ping(buildServer({ providers: [grok], getConfig: () => cfg }));
  assert.equal(Array.from(out.results[0].reply).length, 80);
  assert.equal(out.results[0].reply, "\u{1F600}".repeat(80));
});

test("PM4: pings skip the result cache, and a reply other than pong is flagged", async () => {
  /** @type {any[]} */ const calls = [];
  const cfg = validateConfig({ version: 1, providers: { codex: { enabled: false }, gemini: { enabled: false } } }, {}).resolved;
  const srv = buildServer({ providers: [fake("grok", calls, { answer: () => ({ model: "grok-4.6", isError: false, text: "Pong, sure!" }) })], getConfig: () => cfg });
  const first = await ping(srv);
  await ping(srv);
  assert.equal(calls.length, 2);
  assert.deepEqual([first.results[0].reply, first.results[0].pong], ["Pong, sure!", false]);
});
