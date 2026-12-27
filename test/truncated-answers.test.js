"use strict";
// An answer the provider cut off (output limit, content filter) is flagged, never cached, and
// can object in consensus but never approve.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const bridge = require("../server/openrouter/index.js");
const grok = require("../server/grok/index.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { makeGrokProvider } = require("../core/providers/grok.js");
const { parseReview, settleTruncated } = require("../core/provider.js");
const { makeResultCache } = require("../core/result-cache.js");
const { runToConvergence, buildArbiterPrompt } = require("../core/orchestrate.js");
const { buildServer } = require("../server/mcp/index.js");

const reply = (/** @type {any} */ body) => async () => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(body) });
const chat = (/** @type {string} */ content, /** @type {string} */ finish_reason) => reply({ choices: [{ message: { content }, finish_reason }] });
const viaBridge = (/** @type {any} */ fetchImpl) => makeOpenAICompatibleProvider({
  name: "bedrock", apiBase: "http://x", apiKeyEnv: "", resolveModel: () => "m",
  bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, fetchImpl }) },
});

test("TR1: a partial answer is flagged for length and content_filter, a finished one is not", async () => {
  for (const [finish, want] of /** @type {[string, any][]} */ ([["length", true], ["content_filter", true], ["stop", undefined]])) {
    const r = /** @type {any} */ (await viaBridge(chat("partial", finish)).ask({ prompt: "p" }));
    assert.equal(r.isError, false);
    assert.equal(r.text, "partial", "the text itself is never altered");
    assert.equal(r.truncated, want, finish);
  }
});

test("TR2: Grok flags a response with status incomplete, with and without files", async () => {
  const body = (/** @type {string} */ status) => ({ status, output: [{ type: "message", content: [{ type: "output_text", text: "A partial Grok answer" }] }] });
  const ask = (/** @type {string} */ status, /** @type {any[]} */ files) => makeGrokProvider({ bridge: {
    ...grok,
    runGrok: (/** @type {any} */ a) => grok.runGrok({ ...a, apiKey: "k", forceNoStream: true, fetchImpl: reply(body(status)) }),
    runWithFiles: (/** @type {any} */ a) => grok.runWithFiles({ ...a, apiKey: "k", fetchImpl: async () => new Response(`event: response.${status}\ndata: ${JSON.stringify({ type: `response.${status}`, response: body(status) })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } }) }),
  } }).ask({ prompt: "p", files });
  assert.equal(/** @type {any} */ (await ask("incomplete", [])).truncated, true);
  assert.equal(/** @type {any} */ (await ask("completed", [])).truncated, undefined);
  const inline = [{ path: "AGENTS.md", text: "x", mode: /** @type {const} */ ("inline") }];
  assert.equal(/** @type {any} */ (await ask("incomplete", inline)).truncated, true);
});

test("TR3: a cut-off answer is not cached", () => {
  const cache = makeResultCache();
  const base = /** @type {any} */ ({ provider: "a", model: "m", text: "t", isError: false, ms: 1 });
  cache.set("a", { prompt: "p" }, { ...base, truncated: true });
  assert.equal(cache.get("a", { prompt: "p" }), undefined);
  cache.set("a", { prompt: "p" }, base);
  assert.ok(cache.get("a", { prompt: "p" }));
});

test("TR4: a cut-off review can object but not approve", () => {
  const cut = (/** @type {string} */ text) => /** @type {any} */ (settleTruncated(/** @type {any} */ ({ provider: "a", model: "m", text, isError: false, ms: 1, truncated: true })));
  for (const text of ["VERDICT: APPROVE\n1. Role foo has adm", "The plan starts by"]) {
    const r = cut(text);
    assert.equal(r.isError, true);
    assert.equal(r.errorKind, "truncated");
    assert.match(r.message, /maxTokens/);
    assert.equal(r.text, undefined);
  }
  assert.equal(cut("VERDICT: REJECT").isError, false);
  const issues = "VERDICT: APPROVE\n- [security] role foo has admin rights";
  assert.equal(cut(issues).isError, false);
  assert.equal(parseReview(issues, true).verdict, "REQUEST_CHANGES");
  assert.equal(parseReview(issues).verdict, "APPROVE", "a finished review is parsed as before");
  const whole = /** @type {any} */ ({ provider: "a", isError: false, text: "VERDICT: APPROVE" });
  assert.equal(settleTruncated(whole), whole);
});

const peer = (/** @type {string} */ name, /** @type {any} */ extra) => /** @type {any} */ ({
  name, capabilities: { walksFilesystem: true }, health: async () => ({ ok: true }),
  ask: async (/** @type {any} */ req) => ({ provider: name, model: "m", isError: false, ms: 1, text: "VERDICT: APPROVE", ...(typeof extra === "function" ? extra(req) : extra) }),
});

test("TR5: the server-side loop does not converge on a cut-off approval, and drops a cut-off revision", async () => {
  const opts = { maxRounds: 1, quorumFloor: 2 };
  const whole = await runToConvergence([peer("a", {}), peer("b", {})], { prompt: "plan" }, { ...opts, arbiter: peer("arb", {}) });
  assert.equal(whole.converged, true);
  const cutPeer = await runToConvergence([peer("a", {}), peer("b", { truncated: true })], { prompt: "plan" }, { ...opts, arbiter: peer("arb", {}) });
  assert.equal(cutPeer.converged, false);
  assert.equal(cutPeer.opinions.find((o) => o.source === "b").errorKind, "truncated");
  const cutArbiter = await runToConvergence([peer("a", {}), peer("b", {})], { prompt: "plan" }, { ...opts, maxRounds: 3, arbiter: peer("arb", { truncated: true }) });
  assert.equal(cutArbiter.converged, false);
  assert.equal(cutArbiter.stopReason, "arbiter-revision-failed", "half a plan never replaces the plan");
});

test("TR6: the arbiter is told which opinion was cut off", () => {
  const p = buildArbiterPrompt("q", /** @type {any} */ ([{ text: "one" }, { text: "two", truncated: true }]));
  assert.equal(p.match(/cut off/g)?.length, 1);
  assert.ok(p.indexOf("cut off") > p.indexOf("two"));
});

/** @param {any[]} providers */
const server = (providers) => buildServer(/** @type {any} */ ({ providers, getConfig: () => ({ providers: {}, consensus: { arbiter: "a" }, openrouter: { models: [] } }) }));
const call = async (/** @type {any} */ srv, /** @type {string} */ name, /** @type {any} */ args) => {
  const res = await srv.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return JSON.parse(res.result.content[0].text);
};

test("TR7: ask-all, an expert tool, ask-one and one-shot consensus report the cut-off answer", async () => {
  const srv = server([peer("codex", {}), peer("grok", { truncated: true })]);
  for (const name of ["ask-all", "architect"]) {
    const out = await call(srv, name, { prompt: "q" });
    assert.equal(out.results.find((/** @type {any} */ r) => r.provider === "grok").truncated, true, name);
    assert.equal(out.warnings.length, 1, name);
    assert.match(out.warnings[0], /^grok.*cut off/, name);
  }
  const one = await call(srv, "ask-one", { prompt: "q", provider: "grok" });
  assert.equal(one.result.truncated, true);
  assert.match(one.warnings[0], /cut off/);
  const synth = await call(srv, "consensus", { prompt: "q", synthesizeAlways: true });
  assert.ok(synth.warnings.some((/** @type {string} */ w) => /^grok.*cut off/.test(w)));
});

test("TR8: consensus-step reports a cut-off approval as a failed voice and flags a cut-off objection", async () => {
  const srv = server([
    peer("codex", {}),
    peer("gemini", { truncated: true }),
    peer("grok", { truncated: true, text: "VERDICT: REQUEST_CHANGES\n- [security] admin role" }),
  ]);
  const init = await call(srv, "consensus-step", { action: "init", plan: "p" });
  await call(srv, "consensus-step", { action: "record_blind", sessionId: init.sessionId, blindVerdict: "VERDICT: APPROVE" });
  const { opinions, fileBlind } = await call(srv, "consensus-step", { action: "dispatch_peers", sessionId: init.sessionId });
  const by = Object.fromEntries(opinions.map((/** @type {any} */ o) => [o.source, o]));
  assert.equal(by.gemini.isError, true);
  assert.equal(by.gemini.errorKind, "truncated");
  assert.equal(by.gemini.sawFiles, false);
  assert.equal(by.grok.truncated, true);
  assert.equal(by.grok.verdict, "REQUEST_CHANGES");
  assert.equal(by.grok.criticalIssues.length, 1);
  assert.equal(by.codex.truncated, undefined);
  assert.ok(!fileBlind.includes("gemini"));
});
