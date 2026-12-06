"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { validateConfig } = require("../server/openrouter/config.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const bridge = require("../server/openrouter/index.js");
const { leverFor } = require("../core/analyze.js");

test("BR1: validateConfig accepts a bedrock provider block and bedrock model records", () => {
  const raw = {
    version: 1,
    providers: { bedrock: { enabled: true, apiKeyEnv: "MY_BEDROCK_KEY", apiBase: "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1" } },
    models: { "gpt-bedrock": { provider: "bedrock", model: "openai.gpt-oss-120b-1:0", askAll: true, consensus: true } },
  };
  const { ok, resolved, error } = validateConfig(raw);
  assert.equal(ok, true, error);
  assert.equal(resolved.openrouter.models[0].provider, "bedrock");
  assert.equal(resolved.providers.bedrock.apiKeyEnv, "MY_BEDROCK_KEY");
  assert.equal(resolved.providers.bedrock.apiBase, "https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1");
});

test("BR2: bedrock sends the key as a Bearer token and reasoning_effort as a flat field", async () => {
  /** @type {any} */ let captured = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      captured = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "bedrock says ok" } }], usage: { prompt_tokens: 3, completion_tokens: 3 } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const port = /** @type {any} */ (server.address()).port;
  process.env.BR_TEST_BEDROCK_KEY = "bedrock-api-key-test";
  try {
    const provider = makeOpenAICompatibleProvider({
      name: "bedrock",
      apiBase: `http://127.0.0.1:${port}/openai/v1`,
      apiKeyEnv: "BR_TEST_BEDROCK_KEY",
      reasoningParam: "reasoning_effort",
      resolveModel: (r) => r.model || "",
      bridge,
    });
    const res = await provider.ask({ prompt: "hello", model: "openai.gpt-oss-120b-1:0", reasoningEffort: "high" });
    assert.equal(res.isError, false, res.text);
    assert.equal(res.text, "bedrock says ok");
    assert.equal(captured.url, "/openai/v1/chat/completions");
    assert.equal(captured.auth, "Bearer bedrock-api-key-test");
    assert.equal(captured.body.model, "openai.gpt-oss-120b-1:0");
    assert.equal(captured.body.reasoning_effort, "high");
    assert.equal(captured.body.reasoning, undefined, "Bedrock rejects the OpenRouter reasoning object");
  } finally {
    delete process.env.BR_TEST_BEDROCK_KEY;
    server.close();
  }
});

test("BR3: bedrock health fails without its key env var", async () => {
  delete process.env.BR_TEST_MISSING_KEY;
  const provider = makeOpenAICompatibleProvider({
    name: "bedrock", apiBase: "http://127.0.0.1:1/openai/v1", apiKeyEnv: "BR_TEST_MISSING_KEY",
    reasoningParam: "reasoning_effort", resolveModel: (r) => r.model || "", bridge,
  });
  assert.deepEqual(await provider.health(), { ok: false, reason: "BR_TEST_MISSING_KEY unset" });
});

test("BR4: leverFor maps bedrock:<alias> to its model record", () => {
  assert.deepEqual(leverFor("bedrock:gpt-bedrock"), { kind: "local", alias: "gpt-bedrock" });
});

test("BR5: an unhealthy bedrock provider puts its records in unavailable, not in the dispatch list", () => {
  const { makeRegistry } = require("../core/registry.js");
  const stub = (/** @type {string} */ name) => ({ name, capabilities: {}, health: async () => ({ ok: true }), ask: async () => ({}) });
  const registry = makeRegistry(/** @type {any} */ ([stub("bedrock"), stub("ollama")]));
  const config = /** @type {any} */ ({
    providers: {},
    openrouter: { defaults: {}, models: [
      { alias: "ergo", provider: "bedrock", model: "global.amazon.ergo-1.0", askAll: true, consensus: true },
      { alias: "local", provider: "ollama", model: "llama3.3:70b", askAll: true, consensus: true },
    ] },
  });
  const unhealthy = new Map([["bedrock", "AWS_BEARER_TOKEN_BEDROCK unset"]]);
  for (const sel of [registry.selectForAskAll({ config, expert: "", unhealthy }), registry.selectForConsensus({ config, expert: "", unhealthy })]) {
    assert.deepEqual(sel.providers.map((p) => p.name), ["ollama:local"]);
    assert.deepEqual(sel.unavailable, [{ name: "bedrock:ergo", reason: "AWS_BEARER_TOKEN_BEDROCK unset" }]);
  }
});

test("BR6: a Bedrock API error names Bedrock, not OpenRouter; Ergo ids and xhigh effort pass through", async () => {
  /** @type {any} */ let captured = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      captured = JSON.parse(body);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "The provided model identifier is invalid." }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  const port = /** @type {any} */ (server.address()).port;
  try {
    const provider = makeOpenAICompatibleProvider({
      name: "bedrock", apiBase: `http://127.0.0.1:${port}/openai/v1`, apiKeyEnv: "",
      reasoningParam: "reasoning_effort", resolveModel: (r) => r.model || "", bridge,
    });
    const res = await provider.ask({ prompt: "hello", model: "global.amazon.ergo-1.0", reasoningEffort: "xhigh" });
    assert.equal(res.isError, true);
    assert.match(res.message, /^Bedrock API error 400/);
    assert.equal(captured.model, "global.amazon.ergo-1.0");
    assert.equal(captured.reasoning_effort, "xhigh");
  } finally {
    server.close();
  }
});
