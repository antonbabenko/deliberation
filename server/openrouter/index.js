#!/usr/bin/env node
// @ts-nocheck -- legacy bridge; predates the strict typecheck gate (core-only). Opt-in is a separate pass.
"use strict";

/**
 * Claude Delegator - OpenRouter MCP Bridge
 *
 * Zero-dependency MCP server (JSON-RPC 2.0 over stdio) calling the OpenAI-compatible
 * POST {apiBase}/chat/completions endpoint. Config in ~/.config/deliberation/config.json
 * (override with DELIBERATION_CONFIG; stat-gated hot-reload). Advisory-only.
 * Tools: openrouter, openrouter-reply, openrouter-list.
 */

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_MS = 600_000;

const { parseRetryAfterMs, fetchFailureError, TRUNCATED_NOTE } = require("../../core/provider.js");
const { clampToHostBudget, annotateTimeout } = require("../../core/host-budget.js");
const { groundingNote } = require("../../core/grounding.js");

function isNonEmptyString(v) { return typeof v === "string" && v.trim().length > 0; }
function truncate(s, n) { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n) + "..." : s; }

// A "turn" is { role: 'system'|'user'|'assistant', text, inlineBlocks?: string[] }.
// Build the OpenAI chat `messages` array. Inline blocks (static file context) precede
// user text to establish a canonical prefix for prompt cache hits.
function buildMessages(turns) {
  return (turns || []).map((t) => {
    if (t.role === "user" && Array.isArray(t.inlineBlocks) && t.inlineBlocks.length) {
      return { role: "user", content: [...t.inlineBlocks, t.text].join("\n\n") };
    }
    return { role: t.role, content: t.text };
  });
}

function classifyError(status, code) {
  switch (code) {
    case "missing-auth": return { errorKind: "auth", retryable: false };
    case "unknown-thread": return { errorKind: "unknown-thread", retryable: false };
    case "timeout": return { errorKind: "timeout", retryable: true };
    case "network": return { errorKind: "network", retryable: true };
    case "parse": return { errorKind: "parse", retryable: false };
    case "config": return { errorKind: "config", retryable: false };
    case "model-not-allowed": return { errorKind: "model-not-allowed", retryable: false };
  }
  const s = Number(status);
  if (s === 401 || s === 403) return { errorKind: "auth", retryable: false };
  if (s === 429) return { errorKind: "rate-limit", retryable: true };
  if (s >= 500 && s <= 599) return { errorKind: "upstream", retryable: true };
  return { errorKind: "unknown", retryable: false };
}

// Parse the assistant text out of a chat/completions body. Throws .code="parse" on bad shape.
function parseCompletion(data) {
  const fail = (why) => { const e = new Error(`Parse error: ${why}`); e.code = "parse"; return e; };
  if (!data || typeof data !== "object") throw fail("body was not a JSON object");
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const content = choice && choice.message && choice.message.content;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.filter((p) => p && typeof p.text === "string").map((p) => p.text).join("") : null;
  // An empty answer is an error, never an empty review. Trim only for this check.
  if (typeof text === "string" && text.trim()) return text;
  const finish = choice && typeof choice.finish_reason === "string" ? choice.finish_reason : "";
  const why = text === null ? "no assistant message content in choices[0]" : "empty assistant content";
  // A reasoning model can spend the whole limit on reasoning and return no answer at all.
  const hint = finish === "length" ? " - the output limit ran out (raise the record's maxTokens up to the model's maximum, or lower its reasoningEffort if the model honors it)" : "";
  throw fail(`${why}${finish ? ` (finish_reason: ${finish})` : ""}${hint}`);
}

// finish_reason values that mean the answer stops before its end.
const CUT_OFF_REASONS = new Set(["length", "content_filter"]);

// One chat/completions call. Returns { text, usage, truncated? }. Errors carry .status and/or .code.
// label: provider name in error messages. reasoningParam "reasoning_effort" sends the plain
// OpenAI field (the Gemini API) instead of OpenRouter's `reasoning: {effort}` object.
// maxTokens: output limit, sent as maxTokensParam ("max_tokens"; Bedrock uses "max_completion_tokens").
async function callOpenRouter({ apiBase, apiKey, model, preset, messages, reasoningEffort, temperature, maxTokens, maxTokensParam = "max_tokens", timeoutMs, fetchImpl, hostBudgetRemainingMs, signal, label = "OpenRouter", reasoningParam }) {
  const f = fetchImpl || globalThis.fetch;
  if (typeof f !== "function") { const e = new Error("global fetch unavailable; Node 18+ required"); e.code = "network"; throw e; }
  const base = (apiBase || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const url = `${base}/chat/completions`;
  const payload = { messages, stream: false };
  if (isNonEmptyString(model)) payload.model = model;
  const p = isNonEmptyString(preset) ? preset.trim().replace(/^@preset\//, "") : undefined;
  if (p) payload.preset = p;
  if (isNonEmptyString(reasoningEffort)) {
    if (reasoningParam === "reasoning_effort") payload.reasoning_effort = reasoningEffort;
    else payload.reasoning = { effort: reasoningEffort };
  }
  if (typeof temperature === "number") payload.temperature = temperature;
  if (Number.isInteger(maxTokens) && maxTokens > 0) payload[maxTokensParam] = maxTokens;

  const headers = {
    "Content-Type": "application/json",
    "HTTP-Referer": "https://github.com/antonbabenko/deliberation",
    "X-Title": "deliberation",
  };
  if (isNonEmptyString(apiKey)) headers["Authorization"] = `Bearer ${apiKey}`;

  // Clamped under the host's per-call cap (MCP_TOOL_TIMEOUT): time out here first, naming the cap.
  const hostClamp = clampToHostBudget((typeof timeoutMs === "number" && timeoutMs > 0) ? timeoutMs : DEFAULT_TIMEOUT_MS, process.env, hostBudgetRemainingMs);
  const t = /** @type {number} */ (hostClamp.timeoutMs);
  const controller = new AbortController();
  const abort=()=>controller.abort();
  signal?.addEventListener("abort",abort,{once:true});
  if(signal?.aborted)abort();
  const timer = setTimeout(abort, t);
  // The timer stays armed until the BODY is read, not just the headers. Clearing it at
  // the end of the fetch left `res.text()` unbounded - a slow body could run for tens of
  // minutes past the ceiling while sibling calls died exactly on it.
  let res, bodyText = "";
  try {
    res = await f(url, { method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal, redirect: "error" });
    try { bodyText = await res.text(); } catch (bodyErr) {
      // An abort DURING the body read is still a timeout, not a network fault.
      const bmsg = String((bodyErr && bodyErr.message) || bodyErr);
      if ((bodyErr && bodyErr.name === "AbortError") || /abort/i.test(bmsg)) throw bodyErr;
      // A mid-body socket failure on an OK status (e.g. "TypeError: terminated") must
      // surface as `network` (retryable). Swallowing it left an empty body that then
      // failed JSON.parse as `parse` - non-retryable, so the retry never ran.
      if (res.ok) throw bodyErr;
      // On an error status the body is only diagnostic; keep the status and report empty.
      bodyText = "";
    }
  } catch (err) {
    throw annotateTimeout(fetchFailureError(label, err, t), hostClamp);
  } finally { clearTimeout(timer); signal?.removeEventListener("abort",abort); }

  if (!res.ok) {
    const e = new Error(`${label} API error ${res.status}: ${truncate(bodyText, 500)}`);
    e.status = res.status;
    if (res.status === 429) { const ra = parseRetryAfterMs(res.headers && res.headers.get("retry-after")); if (ra !== undefined) e.retryAfterMs = ra; }
    throw e;
  }
  let data;
  try { data = JSON.parse(bodyText); } catch (e2) { const e = new Error(`Parse error: invalid JSON: ${e2.message}`); e.code = "parse"; throw e; }
  // `usage` is normalized for the debug log only (token counts); never displayed.
  const usage = normalizeUsage(data && data.usage);
  try {
    const text = parseCompletion(data);
    return { text, usage, ...(CUT_OFF_REASONS.has(data.choices[0].finish_reason) ? { truncated: true } : {}) };
  } catch (e) {
    // Keep the token counts on a failed parse: they show whether the output limit was spent.
    if (usage) /** @type {any} */ (e).usage = usage;
    throw e;
  }
}

// Normalize an OpenAI-style usage object to {promptTokens,completionTokens,totalTokens}.
// Returns undefined when no usable counts are present.
function normalizeUsage(u) {
  if (!u || typeof u !== "object") return undefined;
  const out = {};
  if (typeof u.prompt_tokens === "number") out.promptTokens = u.prompt_tokens;
  if (typeof u.completion_tokens === "number") out.completionTokens = u.completion_tokens;
  if (typeof u.total_tokens === "number") out.totalTokens = u.total_tokens;
  return Object.keys(out).length ? out : undefined;
}

const crypto = require("node:crypto");
const { makeConfigReader } = require("./config.js");
const { providerEnabled, disabledMessage } = require("../../core/provider.js");
const { resolveAlias, RESERVED_ALIAS, askAllDelegates, consensusDelegates } = require("./routing.js");
const { inlineFiles } = require("./files.js");
const { undeliveredSummary } = require("../../core/review-files.js");

const CONFIG_PATH = require("../../core/paths.js").resolveConfigPath();
const configReader = makeConfigReader(CONFIG_PATH);

// threadId -> { turns, model, preset, apiBase, reasoningEffort, temperature, maxTokens }. In-memory,
// process-lifetime only (lost on restart; openrouter-reply then returns unknown-thread).
// Grows unbounded across distinct threads - acceptable: advisory sessions are short-lived
// and the bridge is restarted on plugin upgrade. Mirrors server/grok/index.js sessions.
const sessions = new Map();

function sendResponse(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
function sendError(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n"); }
function isObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function hasRequestId(r) { return isObject(r) && Object.prototype.hasOwnProperty.call(r, "id"); }
function logCall(cid, tool, outcome, ms) { process.stderr.write(`[openrouter] ${cid} ${tool} -> ${outcome} in ${ms}ms\n`); }

// Precedence chain (spec 3.5): explicit call arg > per-model override > defaults.
function pick(callArg, modelOverride, defaultsVal) {
  if (callArg !== undefined) return callArg;
  if (modelOverride !== undefined) return modelOverride;
  return defaultsVal;
}

function errorResult(id, e, tool, startedAt) {
  const { errorKind, retryable } = classifyError(e && e.status, e && e.code);
  logCall(id, tool, errorKind, Date.now() - startedAt);
  return { content: [{ type: "text", text: `Error: ${(e && e.message) || String(e)}` }], isError: true, errorKind, retryable };
}

// The system turn always carries the date-grounding note (after the developer-instructions
// when present), so openrouter-reply continuations - persisted from these turns - keep it too.
function buildInitialTurns(developerInstructions, prompt, blocks) {
  const note = groundingNote();
  const system = isNonEmptyString(developerInstructions) ? `${developerInstructions}\n\n${note}` : note;
  return [
    { role: "system", text: system },
    { role: "user", text: prompt, inlineBlocks: blocks || [] },
  ];
}

function stripTrailingSlashes(s) {
  return typeof s === "string" ? s.replace(/\/+$/, "") : "";
}

/**
 * Resolve effective apiBase, apiKeyEnv name, and apiKey value for a delegate in the standalone bridge.
 * Rules (spec 3):
 * 1. apiKeyEnv is set on the record: use that env var. If unset or empty, send no key. Never fall through.
 * 2. The record has no apiBase, or its apiBase equals or.apiBase after stripping trailing slashes: use provider key.
 * 3. Otherwise, send no key.
 */
function resolveEffectiveAuth(delegate, or) {
  const providerApiBase = or.apiBase || "https://openrouter.ai/api/v1";
  const providerKeyEnv = or.apiKeyEnv || "OPENROUTER_API_KEY";

  if (isNonEmptyString(delegate && delegate.apiKeyEnv)) {
    const envName = delegate.apiKeyEnv.trim();
    const key = process.env[envName] || "";
    return {
      apiBase: delegate.apiBase || providerApiBase,
      apiKeyEnv: envName,
      apiKey: key,
    };
  }

  const recBase = delegate && delegate.apiBase;
  if (!recBase || stripTrailingSlashes(recBase) === stripTrailingSlashes(providerApiBase)) {
    const envName = providerKeyEnv;
    const key = process.env[envName] || "";
    return {
      apiBase: recBase || providerApiBase,
      apiKeyEnv: envName,
      apiKey: key,
    };
  }

  return {
    apiBase: recBase,
    apiKeyEnv: null,
    apiKey: "",
  };
}

// Resolve args -> delegate {model, preset, ...overrides} or { _error: 'model-not-allowed' }.
function resolveDelegate(or, args) {
  if (isNonEmptyString(args.alias)) {
    const d = resolveAlias(or, args.alias);
    if (!d || (d.provider && d.provider !== "openrouter")) return { _error: "model-not-allowed" };
    return isNonEmptyString(args.preset) ? { ...d, preset: args.preset.trim() } : d;
  }
  if (isNonEmptyString(args.model)) {
    if (!or.allowRawModel) return { _error: "model-not-allowed" };
    return {
      model: args.model.trim(),
      preset: isNonEmptyString(args.preset) ? args.preset.trim() : (or.preset || (or.defaults && or.defaults.preset)),
    };
  }
  if (isNonEmptyString(args.preset)) {
    const p = args.preset.trim().replace(/^@preset\//, "");
    if (!or.allowRawModel) {
      const allowedPresets = new Set(
        [or.preset, or.defaults?.preset, ...(or.models || []).map((m) => m.preset)]
          .filter(Boolean)
          .map((s) => s.replace(/^@preset\//, ""))
      );
      if (!allowedPresets.has(p)) return { _error: "model-not-allowed" };
    }
    return { preset: p };
  }
  const def = resolveAlias(or, RESERVED_ALIAS);
  if (def) {
    if (def.provider && def.provider !== "openrouter") return { _error: "model-not-allowed" };
    return def;
  }
  if (or.preset || (or.defaults && or.defaults.preset)) {
    return { preset: or.preset || (or.defaults && or.defaults.preset) };
  }
  return { _error: "model-not-allowed" };
}

const TOOL_PROPS = {
  prompt: { type: "string", description: "The delegation prompt" },
  "developer-instructions": { type: "string", description: "Expert system instructions" },
  alias: { type: "string", description: "Configured delegate alias (preferred)" },
  model: { type: "string", description: "Raw OpenRouter model slug; honored only when allowRawModel:true" },
  preset: { type: "string", description: "OpenRouter preset id or slug (e.g. 'cheapest-first')" },
  reasoning_effort: { type: "string", description: "low|medium|high (provider-dependent)" },
  temperature: { type: "number" },
  timeout: { type: "number", description: "Soft timeout ms, 1..600000" },
  files: { type: "array", description: "Text-inline files: each item has path or dir (file_id/file_url rejected). A path entry may set headBytes (positive integer) to send only the first N bytes, cut at a line break and marked as truncated; dir entries keep maxBytes as the walk cap." },
  roots: { type: "array", items: { type: "string" }, description: "Absolute dirs to resolve files[].path/dir" },
  cwd: { type: "string" },
  sandbox: { type: "string", description: "Accepted for parity; ignored." },
};

const handlers = {
  initialize: (id, _p, respond) => {
    if (!respond) return;
    sendResponse(id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "deliberation-openrouter", version: "1.0.0" } });
  },
  "notifications/initialized": () => {},
  "tools/list": (id, _p, respond) => {
    if (!respond) return;
    sendResponse(id, { tools: [
      { name: "openrouter", description: "Start an OpenRouter expert session (advisory only). Pick a configured `alias`.", inputSchema: { type: "object", properties: TOOL_PROPS, required: ["prompt"] } },
      { name: "openrouter-reply", description: "Continue an OpenRouter session by threadId (in-memory; lost on restart).", inputSchema: { type: "object", properties: { threadId: { type: "string" }, prompt: { type: "string" }, files: TOOL_PROPS.files, roots: TOOL_PROPS.roots, alias: TOOL_PROPS.alias, model: TOOL_PROPS.model, preset: TOOL_PROPS.preset, reasoning_effort: TOOL_PROPS.reasoning_effort, temperature: TOOL_PROPS.temperature, timeout: TOOL_PROPS.timeout, cwd: TOOL_PROPS.cwd }, required: ["threadId", "prompt"] } },
      { name: "openrouter-list", description: "List configured OpenRouter delegates and settings. Pass mode ('ask-all'|'consensus') + optional expert to also get the resolved `selected` delegate set (selection applied server-side from the live config).", inputSchema: { type: "object", properties: { mode: { type: "string", enum: ["ask-all", "consensus"] }, expert: { type: "string" } } } },
    ] });
  },
  "tools/call": async (id, params, respond) => {
    const startedAt = Date.now();
    if (!isObject(params) || !isNonEmptyString(params.name)) { if (respond) sendError(id, -32602, "Invalid params"); return; }
    const { name, arguments: args } = params;
    if (!isObject(args)) { if (respond) sendError(id, -32602, "Invalid params: arguments must be an object"); return; }

    const cfg = configReader.get();
    if (!cfg.ok) {
      if (name === "openrouter-list") {
        // When a broken config is paired with a mode request, still echo an empty `selected`
        // so the caller dispatches nothing (never a stale set) rather than missing the field.
        const errPayload = { delegates: [], defaultModelSet: false, maxFanout: 3, maxFanoutHigh: false, error: cfg.error };
        if (isObject(args) && (args.mode === "ask-all" || args.mode === "consensus")) {
          errPayload.mode = args.mode;
          if (typeof args.expert === "string") errPayload.expert = args.expert;
          errPayload.selected = [];
          if (args.mode === "ask-all") errPayload.omitted = [];
        }
        if (respond) sendResponse(id, { content: [{ type: "text", text: JSON.stringify(errPayload) }] });
        logCall(id, name, "config", Date.now() - startedAt);
        return;
      }
      if (respond) sendResponse(id, errorResult(id, { code: "config", message: cfg.error }, name, startedAt));
      return;
    }
    const or = cfg.resolved.openrouter;
    // providers.openrouter.enabled: false - answer before any request. openrouter-list stays (no network).
    if ((name === "openrouter" || name === "openrouter-reply") && !providerEnabled(cfg.resolved, "openrouter")) {
      logCall(id, name, "disabled", Date.now() - startedAt);
      if (respond) sendResponse(id, { content: [{ type: "text", text: `Error: ${disabledMessage("openrouter", CONFIG_PATH)}` }], isError: true, errorKind: "disabled", retryable: false });
      return;
    }

    if (name === "openrouter-list") {
      if (!respond) return;
      // Only openrouter records: the `openrouter` tool rejects ollama/lmstudio aliases.
      const listOr = { ...or, models: or.models.filter((m) => (m.provider || "openrouter") === "openrouter") };
      // Shape a resolved model into the wire form (matches `delegates` entries below).
      const shape = (m) => ({
        alias: m.alias, model: m.model, experts: m.experts, askAll: m.askAll, consensus: m.consensus, default: m.default === true,
        builtin: m.builtin === true,
        preset: pick(undefined, m.preset, (or.defaults && or.defaults.preset) || or.preset) ?? null,
        // Resolved effort the bridge would use absent a per-call override: per-model > defaults > null.
        reasoning_effort: pick(undefined, m.reasoning_effort, or.defaults.reasoning_effort) ?? null,
      });
      const payload = {
        delegates: listOr.models.map(shape),
        defaultModel: or.defaultModel || null,
        defaultPreset: or.preset || (or.defaults && or.defaults.preset) || null,
        defaultModelSet: !!or.defaultModel, maxFanout: or.maxFanout, maxFanoutHigh: or.maxFanout > 10,
        // Per-entry validation failures (kept-valid delegates above; these were skipped).
        // Each: { index, alias, reason, suggestedAlias? }. Empty when the config is clean.
        invalidModels: or.invalidModels || [],
      };
      // Server-side selection: when a mode is requested, return the resolved `selected` set
      // (and `omitted` for ask-all's maxFanout overflow) from the canonical routing selectors.
      // This is the single source of selection truth; callers MUST dispatch exactly `selected`
      // instead of re-deriving askAll/consensus/expert eligibility in command prose.
      const mode = args.mode;
      if (mode === "ask-all" || mode === "consensus") {
        const expert = typeof args.expert === "string" ? args.expert : undefined;
        payload.mode = mode;
        if (expert !== undefined) payload.expert = expert;
        if (mode === "ask-all") {
          const out = askAllDelegates(listOr, expert);
          payload.selected = out.selected.map(shape);
          payload.omitted = out.omitted.map(shape);
        } else {
          payload.selected = consensusDelegates(listOr, expert).map(shape);
        }
      }
      sendResponse(id, { content: [{ type: "text", text: JSON.stringify(payload) }] });
      logCall(id, name, "ok", Date.now() - startedAt);
      return;
    }

    if (name !== "openrouter" && name !== "openrouter-reply") { if (respond) sendError(id, -32601, `Tool not found: ${name}`); return; }
    if (!isNonEmptyString(args.prompt)) { if (respond) sendError(id, -32602, "Invalid params: 'prompt' is required"); return; }
    if (args.timeout !== undefined && (typeof args.timeout !== "number" || args.timeout <= 0 || args.timeout > MAX_MS)) { if (respond) sendError(id, -32602, "Invalid params: 'timeout' must be 1..600000"); return; }
    if (args.alias !== undefined && args.model !== undefined) { if (respond) sendResponse(id, errorResult(id, { code: "config", message: "pass at most one of alias/model" }, name, startedAt)); return; }
    if (args.roots !== undefined && (!Array.isArray(args.roots) || args.roots.some((r) => typeof r !== "string"))) {
      if (respond) sendError(id, -32602, "Invalid params: 'roots' must be an array of strings");
      return;
    }

    let delegate = null, priorSession = null, threadId;
    let effectiveApiBase, effectiveApiKeyEnv, effectiveApiKey;

    if (name === "openrouter-reply") {
      if (!isNonEmptyString(args.threadId)) { if (respond) sendError(id, -32602, "Invalid params: 'threadId' required"); return; }
      threadId = args.threadId.trim();
      priorSession = sessions.get(threadId);
      if (!priorSession) { if (respond) sendResponse(id, errorResult(id, { code: "unknown-thread", message: `unknown threadId "${threadId}"` }, name, startedAt)); return; }

      // Keep session if no alias/model passed, or if the passed alias/model matches priorSession:
      // - If alias passed: compare by alias (priorSession.alias).
      // - If model passed: raw model; matches only if priorSession had no alias and matching model.
      const hasAlias = isNonEmptyString(args.alias);
      const hasModel = isNonEmptyString(args.model);
      const keepSession = (!hasAlias && !hasModel) ||
        (hasAlias && priorSession.alias !== null && args.alias.trim() === priorSession.alias) ||
        (!hasAlias && hasModel && priorSession.alias === null && args.model.trim() === priorSession.model);

      if (keepSession) {
        delegate = {
          alias: priorSession.alias,
          model: priorSession.model,
          preset: isNonEmptyString(args.preset) ? args.preset.trim() : priorSession.preset,
          reasoning_effort: priorSession.reasoningEffort,
          temperature: priorSession.temperature,
          maxTokens: priorSession.maxTokens,
          timeout: priorSession.timeout,
        };
        effectiveApiBase = priorSession.apiBase;
        effectiveApiKeyEnv = priorSession.apiKeyEnv;
        effectiveApiKey = (effectiveApiKeyEnv ? process.env[effectiveApiKeyEnv] : undefined) || "";
      } else {
        delegate = resolveDelegate(or, args);
        if (delegate && delegate._error) { if (respond) sendResponse(id, errorResult(id, { code: delegate._error, message: "alias/model not in allowlist" }, name, startedAt)); return; }
        const auth = resolveEffectiveAuth(delegate, or);
        effectiveApiBase = auth.apiBase;
        effectiveApiKeyEnv = auth.apiKeyEnv;
        effectiveApiKey = auth.apiKey;
      }
    } else {
      threadId = crypto.randomUUID();
      delegate = resolveDelegate(or, args);
      if (delegate && delegate._error) { if (respond) sendResponse(id, errorResult(id, { code: delegate._error, message: "alias/model not in allowlist" }, name, startedAt)); return; }
      const auth = resolveEffectiveAuth(delegate, or);
      effectiveApiBase = auth.apiBase;
      effectiveApiKeyEnv = auth.apiKeyEnv;
      effectiveApiKey = auth.apiKey;
    }

    if (delegate && delegate._error) { if (respond) sendResponse(id, errorResult(id, { code: delegate._error, message: "alias/model not in allowlist" }, name, startedAt)); return; }
    const effectivePreset = pick(args.preset, delegate && delegate.preset, (or.defaults && or.defaults.preset) || or.preset);
    if (!delegate || (!delegate.model && !effectivePreset)) { if (respond) sendResponse(id, errorResult(id, { code: "model-not-allowed", message: "no alias/model resolved and no defaultModel set" }, name, startedAt)); return; }

    let blocks = [], fileDelivery = [];
    if (args.files) {
      try {
        const roots = Array.isArray(args.roots) && args.roots.length ? args.roots : [args.cwd || process.cwd()];
        ({ blocks, fileDelivery } = inlineFiles(args.files, { roots }));
      } catch (e) { if (respond) sendResponse(id, errorResult(id, { code: "config", message: e.message }, name, startedAt)); return; }
    }

    const reasoningEffort = pick(args.reasoning_effort, delegate.reasoning_effort, or.defaults.reasoning_effort);
    const temperature = pick(args.temperature, delegate.temperature, or.defaults.temperature);
    // providers.openrouter.timeout is the config layer's merge of
    // providers.openrouter.defaults.timeout with providers.defaults.timeout, so the
    // shared knob reaches this standalone bridge too - not only the unified server.
    const resolvedProviders = (cfg.resolved && cfg.resolved.providers) || {};
    const cfgProviderTimeout = (resolvedProviders.openrouter && resolvedProviders.openrouter.timeout) || undefined;
    const timeoutMs = pick(args.timeout, delegate.timeout, or.defaults.timeout !== undefined ? or.defaults.timeout : cfgProviderTimeout);
    const apiBase = effectiveApiBase;
    const apiKey = effectiveApiKey;

    const turns = priorSession
      ? [...priorSession.turns, { role: "user", text: args.prompt, inlineBlocks: blocks }]
      : buildInitialTurns(args["developer-instructions"], args.prompt, blocks);

    try {
      const out = await callOpenRouter({ apiBase, apiKey, model: delegate.model, preset: effectivePreset, messages: buildMessages(turns), reasoningEffort, temperature, maxTokens: delegate.maxTokens, timeoutMs });
      sessions.set(threadId, {
        turns: [...turns, { role: "assistant", text: out.text }],
        alias: delegate.alias || null,
        model: delegate.model,
        preset: effectivePreset,
        apiBase,
        apiKeyEnv: effectiveApiKeyEnv,
        reasoningEffort,
        temperature,
        maxTokens: delegate.maxTokens,
        timeout: delegate.timeout,
      });
      if (respond) {
        // Skipped files ride as structured rows, not as text appended to the answer.
        const fileNotes = fileDelivery.filter((r) => !r.delivered);
        // A client that forwards only `content` still sees the skips, as one bounded trailing line.
        const tail = fileNotes.length ? `\n\n[attachments not delivered: ${undeliveredSummary(fileNotes)}]` : "";
        const cut = out.truncated ? `\n\n[${TRUNCATED_NOTE}]` : "";
        sendResponse(id, { content: [{ type: "text", text: out.text + cut + tail }], threadId, ...(out.truncated ? { truncated: true } : {}), ...(fileNotes.length ? { fileNotes } : {}) });
      }
      logCall(id, name, "ok", Date.now() - startedAt);
    } catch (e) {
      if (respond) sendResponse(id, errorResult(id, e, name, startedAt));
    }
  },
};

async function processLine(line) {
  if (!line.trim()) return;
  let request; try { request = JSON.parse(line); } catch (_) { return; }
  const respond = hasRequestId(request);
  if (!isObject(request) || typeof request.method !== "string") { if (respond) sendError(request.id, -32600, "Invalid Request"); return; }
  const handler = handlers[request.method];
  if (!handler) { if (respond) sendError(request.id, -32601, `Method not found: ${request.method}`); return; }
  try { await handler(request.id, request.params, respond); }
  catch (e) { if (respond) sendError(request.id, -32603, `Internal error: ${e.message}`); }
}

if (require.main === module) {
  let buffer = "";
  // Dispatch each request CONCURRENTLY (do not await/chain). processLine awaits its handler
  // and catches internally; JSON-RPC correlates replies by id and Node serializes stdout
  // writes, so parallel tool calls overlap without reordering or frame-interleaving hazard.
  const enqueue = (line) => { void processLine(line); };
  process.stdin.on("data", (chunk) => { buffer += chunk.toString(); const lines = buffer.split("\n"); buffer = lines.pop(); for (const l of lines) enqueue(l); });
  process.stdin.on("end", () => { if (buffer) { enqueue(buffer); buffer = ""; } });
  if (typeof globalThis.fetch !== "function") { console.error("OpenRouter bridge requires Node 18+ (global fetch unavailable)."); process.exit(1); }
}

module.exports = { buildMessages, classifyError, parseCompletion, callOpenRouter, buildInitialTurns, inlineFiles, resolveDelegate, resolveEffectiveAuth, DEFAULT_TIMEOUT_MS, MAX_MS, isNonEmptyString, truncate };
