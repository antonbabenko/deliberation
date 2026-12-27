"use strict";

const { scopeFiles } = require("../file-roots.js");
/** @typedef {import("../types.js").Provider} Provider */
/** @typedef {import("../types.js").DelegationRequest} DelegationRequest */
const crypto = require("node:crypto");
const { toErrorResult, PROVIDER_LABELS } = require("../provider.js");
const { spendHostBudget } = require("../host-budget.js");

// Cap the in-memory session map so a long-running server cannot leak unbounded
// conversation history. Oldest (insertion-order) entry is evicted past the cap.
const MAX_SESSIONS = 100;

/**
 * @param {Object} opts
 * @param {string} [opts.name]
 * @param {string} opts.apiBase
 * @param {string} opts.apiKeyEnv
 * @param {import("../key-command.js").KeyCommand} [opts.keyCommand]  supplies the key instead of
 *   apiKeyEnv; a key the endpoint rejects (401/403) is fetched again once per call.
 * @param {(req:DelegationRequest)=>string} opts.resolveModel
 * @param {(req:DelegationRequest)=>(string|undefined)} [opts.resolvePreset]
 * @param {string} [opts.preset]
 * @param {Object} [opts.bridge]  // injectable for tests; defaults to the real bridge
 * @param {string} [opts.reasoningParam]  "reasoning_effort" sends the flat field instead of
 *   OpenRouter's `reasoning: { effort }` object, for endpoints that reject the object.
 * @param {boolean} [opts.keyOptional]  health() is ok without the key (a keyless endpoint); the key
 *   is still sent when the variable is set.
 * @param {number} [opts.timeoutMs]  construction-time default per-call ceiling (ms), from
 *   providers.openrouter.timeout / providers.defaults.timeout. A pinned alias's
 *   models.<alias>.timeout still wins - registry.js merges it into req.timeoutMs first.
 * @returns {Provider}
 */
function makeOpenAICompatibleProvider(opts) {
  const { name = "openrouter", apiBase, apiKeyEnv, resolveModel, resolvePreset, preset: defaultPreset, reasoningParam, keyOptional, keyCommand } = opts;
  // Undefined (not 0) when unset, so the bridge applies its own default.
  const defaultTimeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : undefined;
  // Core is transport-agnostic: the caller injects the bridge. Cast to any - the
  // CJS bridge exports as a bare Object, and the cast also stops tsc from
  // deep-checking the legacy bridge transitively.
  const bridge = /** @type {any} */ (opts.bridge);
  if (!bridge) throw new Error("makeOpenAICompatibleProvider requires opts.bridge (core is transport-agnostic; inject the bridge)");
  const sessions = new Map(); // threadId -> turns

  return /** @type {any} */ ({
    name,
    capabilities: { canImplement: false, fileUpload: false, multiTurn: true, walksFilesystem: false },
    /** Test-only: current number of cached sessions. */
    get __sessionCount() { return sessions.size; },
    async health() {
      // Not run here: health is a cheap probe, and a failing command reports itself on the call.
      if (!apiKeyEnv || keyOptional || keyCommand) return { ok: true };
      return process.env[apiKeyEnv] ? { ok: true } : { ok: false, reason: `${apiKeyEnv} unset` };
    },
    async ask(/** @type {import("../types.js").DelegationRequest} */ req) {
      const started = Date.now();
      const model = req.model !== undefined ? req.model : resolveModel(req);
      const preset = req.preset ?? (resolvePreset ? resolvePreset(req) : defaultPreset);
      const effectiveModel = model || (preset ? (preset.startsWith("@preset/") ? preset : `@preset/${preset}`) : "");
      const prior = req.threadId && sessions.get(req.threadId);
      // Inline attached files into TEXT blocks before building turns. buildInitialTurns
      // (and the prior-session user turn) expect already-inlined strings; passing the raw
      // { path, mode } objects makes buildMessages string-coerce them to "[object Object]".
      /** @type {string[]} */ let blocks = [];
      /** @type {import("../types.js").FileDelivery[]|undefined} */ let fileDelivery;
      if (req.files && req.files.length) {
        try {
          // Defaults guard a bridge that returns only { blocks }.
          ({ blocks = [], fileDelivery = [] } = bridge.inlineFiles(scopeFiles(req.files), { roots: [req.cwd || process.cwd()] }));
        } catch (e) {
          return toErrorResult(name, effectiveModel, started, /** @type {any} */ (e), () => ({ errorKind: "config", retryable: false }), { reasoningEffort: req.reasoningEffort ?? null });
        }
      }
      const turns = prior
        ? [...prior, { role: "user", text: req.prompt, inlineBlocks: blocks }]
        : bridge.buildInitialTurns(req.developerInstructions, req.prompt, blocks);
      try {
        const timeoutMs = typeof req.timeoutMs === "number" && req.timeoutMs > 0 ? req.timeoutMs : defaultTimeoutMs;
        const viaCommand = keyCommand && !req.apiKey ? keyCommand : undefined;
        const call = (/** @type {string|undefined} */ apiKey) => {
          // Fetching a key and a rejected first try spend the same limits as the answer.
          const spent = viaCommand ? Date.now() - started : 0;
          if (viaCommand && (req.signal?.aborted || (timeoutMs !== undefined && spent >= timeoutMs))) {
            throw Object.assign(new Error(`${PROVIDER_LABELS[name] || name} timed out before the request was sent`), { code: "timeout" });
          }
          return bridge.callOpenRouter({
            apiBase, apiKey, model, preset,
            messages: bridge.buildMessages(turns),
            reasoningEffort: req.reasoningEffort, reasoningParam, temperature: req.temperature, maxTokens: req.maxTokens, label: PROVIDER_LABELS[name] || name,
            timeoutMs: timeoutMs === undefined ? undefined : timeoutMs - spent,
            hostBudgetRemainingMs: spendHostBudget(req.hostBudgetRemainingMs, spent),signal:req.signal,
          });
        };
        const apiKey = viaCommand ? await viaCommand.get() : req.apiKey || (apiKeyEnv ? process.env[apiKeyEnv] : undefined);
        const { text, usage, truncated } = await Promise.resolve(apiKey).then(call).catch(async (/** @type {any} */ e) => {
          if (!viaCommand || !(e && (e.status === 401 || e.status === 403))) throw e;
          const fresh = await viaCommand.get(apiKey);
          if (fresh === apiKey) throw e;
          return call(fresh);
        });
        // retain:false (consensus-step peers) keeps no conversation: review text stays out of the store.
        const threadId = req.retain === false ? undefined : req.threadId || crypto.randomUUID();
        if (threadId) {
          sessions.set(threadId, [...turns, { role: "assistant", text }]);
          if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
        }
        // Skipped files (missing/binary/over-cap/over-budget) are reported as structured rows,
        // never appended to the reply text, where a review parser would read them as issues.
        const fileNotes = fileDelivery ? fileDelivery.filter((r) => !r.delivered) : [];
        // `req.reasoningEffort` is already the EFFECTIVE effort on the ask-all/consensus
        // path: registry.js `pinAlias` merges the per-alias `reasoning_effort` into the
        // request before this runs. (The global `openrouter.defaults` block applies only
        // on the standalone /ask-openrouter bridge, not here.) So echoing it is correct.
        return { provider: name, model: effectiveModel, text, threadId, isError: false, ms: Date.now() - started, reasoningEffort: req.reasoningEffort ?? null, usage, ...(truncated ? { truncated: true } : {}),
          ...(fileDelivery ? { fileDelivery } : {}), ...(fileNotes.length ? { fileNotes } : {}) };
      } catch (e) {
        return toErrorResult(name, effectiveModel, started, /** @type {any} */ (e), bridge.classifyError, { reasoningEffort: req.reasoningEffort ?? null });
      }
    },
  });
}

module.exports = { makeOpenAICompatibleProvider, MAX_SESSIONS };
