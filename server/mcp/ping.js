"use strict";
// `ping-models`: one tiny call to every model that takes part in ask-all or consensus, so a
// user can check config, credentials, timeouts and token counts before a real run. Each call
// uses the model's configured settings (model, effort, timeout, maxTokens) and skips the cache.

const { pinAlias } = require("../../core/registry.js");
const { providerEnabled } = require("../../core/provider.js");
const { hostBudgetMs: hostCapMs, HOST_BUDGET_MARGIN_MS, HOST_BUDGET_MIN_MS } = require("../../core/host-budget.js");

const PING_PROMPT = "This is a connectivity check. Reply with exactly one word: pong";
const MAX_MESSAGE_CHARS = 300;
const MAX_REPLY_CHARS = 80;
/** Cut by code point, so an emoji or other astral character is never split in half. @param {string} s @param {number} n */
const cut = (s, n) => Array.from(s).slice(0, n).join("");
const CODEX_LOGIN_FIX = "run the codex-login tool (or /deliberation:codex-login), then ping again";
const DOCTOR_FIX = "run /deliberation:doctor (or the doctor tool) for this provider's fix, then ping again";
/** @param {string} name  provider or record name */
const loginFix = (name) => (name.split(":")[0] === "codex" ? CODEX_LOGIN_FIX : "log this provider in, then ping again");

/** @typedef {import("../../core/types.js").Provider} Provider */

/**
 * True once the host's tool-call cap has less than the floor a call would be given left.
 * The remaining-budget helper never reads below that floor, so it cannot say this itself.
 * @param {number} capStart  the tool call's entry time
 */
function hostCapSpent(capStart) {
  const cap = hostCapMs();
  return cap !== null && cap - HOST_BUDGET_MARGIN_MS - (Date.now() - capStart) <= HOST_BUDGET_MIN_MS;
}

/**
 * @param {Object} deps
 * @param {any} deps.registry  makeRegistry() result
 * @param {Provider[]} deps.providers  the registered base providers
 * @param {any} deps.config  the dispatch config (resolved)
 * @param {(providers: Provider[]) => Promise<{unhealthy: Map<string,string>, needsLogin: Set<string>}>} deps.probeHealth
 * @param {(p: Provider, req: any, opts: any) => Promise<any>} deps.askOne
 * @param {any} [deps.logger]
 * @param {number} [deps.startedAt]
 * @param {AbortSignal} [deps.signal]  the tool call's cancellation
 */
async function runPing({ registry, providers, config, probeHealth, askOne, logger, startedAt, signal }) {
  const { unhealthy, needsLogin } = await probeHealth(providers);
  const or = (config && config.openrouter) || {};
  /** @type {{name: string, reason: string, fix?: string}[]} */
  const unavailable = [];
  /** @type {{p: Provider, context: "ask"|"consensus"}[]} */
  const targets = [];

  // Built-ins (codex, gemini, grok): the registry's own enabled + health filter, no records.
  const builtins = registry.selectForConsensus({ config: { ...config, openrouter: { ...or, models: [] } }, expert: "", unhealthy });
  unavailable.push(...builtins.unavailable.map((/** @type {any} */ u) => ({ fix: DOCTOR_FIX, ...u })));
  for (const p of builtins.providers) {
    // A ping must never start a device login: report it instead.
    if (needsLogin.has(p.name)) unavailable.push({ name: p.name, reason: "no login yet", fix: loginFix(p.name) });
    else targets.push({ p, context: "ask" });
  }

  // Every record with askAll or consensus on, whatever its experts list and the fan-out cap.
  const byName = new Map(providers.map((p) => [p.name, p]));
  for (const m of or.models || []) {
    if (m.askAll === false && m.consensus !== true) continue;
    const prov = m.provider || "openrouter";
    const name = `${prov}:${m.alias}`;
    const base = byName.get(prov);
    // Config loading already drops records of a disabled provider; checked again so a ping never bills one.
    if (!providerEnabled(config, prov) || (prov === "openrouter" && or.enabled === false)) continue;
    if (!base) { unavailable.push({ name, reason: `provider "${prov}" is not registered`, fix: `use a supported provider in models["${m.alias}"].provider` }); continue; }
    const reason = unhealthy.get(prov);
    if (reason) { unavailable.push({ name, reason, fix: DOCTOR_FIX }); continue; }
    if (needsLogin.has(prov)) { unavailable.push({ name, reason: "no login yet", fix: loginFix(name) }); continue; }
    targets.push({ p: pinAlias(base, m, prov === "openrouter" ? or.defaults : undefined, config), context: m.askAll === false ? "consensus" : "ask" });
  }

  /** @param {{p: Provider, context: "ask"|"consensus"}} target */
  const pingOne = async ({ p, context }) => {
    /** @type {any} */ let settings = {};
    /** @type {any} */ let r;
    const t0 = Date.now();
    // One target that throws must not cost the user the other rows.
    const capStart = typeof startedAt === "number" ? startedAt : t0;
    let dispatched = false;
    // A cancelled tool call, or one whose host cap is spent, sends nothing more. Checked first and
    // again after every await, so neither a failing resolver nor a slow probe can hide it.
    const stopped = () => (signal && signal.aborted
      ? { isError: true, errorKind: "cancelled", message: "not called: the tool call was cancelled", ms: 0 }
      : hostCapSpent(capStart)
        ? { isError: true, errorKind: "skipped", message: "not called: the host tool-call cap (MCP_TOOL_TIMEOUT) was used up by the models before it on this provider", ms: 0 }
        : null);
    let early = stopped();
    if (!early) {
      try {
        settings = (p.resolveSettings && p.resolveSettings({ prompt: "", context })) || {};
      } catch (e) {
        // Settings that cannot be resolved would fail the call too: report it, send nothing.
        early = { isError: true, errorKind: "config", message: `not called: settings could not be resolved (${String((e && /** @type {any} */ (e).message) || e)})`, ms: 0 };
      }
    }
    if (early) r = early;
    else try {
      // Checked again right before the call: a provider that is down or needs a login now is never called.
      const h = stopped() ? null : /** @type {any} */ (await p.health());
      const stop = stopped();
      if (stop) {
        r = stop;
      } else if (!(h && h.ok)) {
        r = { isError: true, errorKind: "unavailable", message: (h && h.reason) || "health check failed", ms: 0 };
      } else if (h.needsLogin === true) {
        r = { isError: true, errorKind: "auth", message: `no login yet: ${loginFix(p.name)}`, ms: 0 };
      } else {
        dispatched = true;
        r = await askOne(p, { prompt: PING_PROMPT, context, signal, noLogin: true }, { logger, tool: "ping-models", startedAt });
      }
    } catch (e) {
      const text = String((e && /** @type {any} */ (e).message) || e);
      const failed = { isError: true, errorKind: "unknown", message: text, ms: Date.now() - t0 };
      // Queued labels (cancelled / skipped, "not called") apply only before dispatch. A sent call keeps
      // its own error text; one that threw because the tool call was cancelled says so as well.
      r = !dispatched ? (stopped() || failed)
        : signal && signal.aborted ? { ...failed, errorKind: "cancelled", message: `aborted while running because the tool call was cancelled; it may still be billed (${text})` }
          : failed;
    }
    // A call that was running when the tool call was cancelled comes back as a timeout: say what happened.
    // Only a timeout is relabelled: that is how an aborted running call comes back. A provider's own error keeps its text.
    if (dispatched && r.isError && r.errorKind === "timeout" && signal && signal.aborted) {
      r = { ...r, errorKind: "cancelled", message: "aborted while running because the tool call was cancelled; it may still be billed" };
    }
    const reply = typeof r.text === "string" ? r.text.trim() : "";
    return {
      name: p.name,
      context,
      model: r.model || settings.model || null,
      // An error row may carry no effort; show the configured one (a CLI's explicit null stays null).
      reasoningEffort: r.reasoningEffort !== undefined ? r.reasoningEffort : (settings.reasoningEffort ?? null),
      timeoutMs: typeof settings.timeoutMs === "number" ? settings.timeoutMs : null,
      maxTokens: typeof settings.maxTokens === "number" ? settings.maxTokens : null,
      ms: r.ms,
      ok: !r.isError,
      // true: the request was handed to the provider path (it may be billed); false: never sent
      // (cancelled or skipped while queued, provider down, no login), so not billed.
      called: dispatched,
      ...(r.isError ? { errorKind: r.errorKind, message: cut(String(r.message || ""), MAX_MESSAGE_CHARS) } : {}),
      // The deadline the attempt behind this row ran under, and what set it, as callProvider
      // recorded them (after a retry: the retry's). "host" = the host's tool-call cap.
      deadlineMs: r.provenance && typeof r.provenance.grantedTimeoutMs === "number" ? r.provenance.grantedTimeoutMs : null,
      deadlineSource: (r.provenance && r.provenance.ceilingSource) || null,
      tokensIn: r.usage && typeof r.usage.promptTokens === "number" ? r.usage.promptTokens : null,
      tokensOut: r.usage && typeof r.usage.completionTokens === "number" ? r.usage.completionTokens : null,
      ...(r.isError ? {} : { reply: cut(reply, MAX_REPLY_CHARS), pong: /^pong[.!]?$/i.test(reply), ...(r.truncated ? { truncated: true } : {}) }),
    };
  };

  // Providers run in parallel; the models on one provider run one at a time, so a shared
  // quota does not turn the check itself into a rate-limit failure.
  /** @type {any[]} */ const results = new Array(targets.length);
  /** @type {Map<string, number[]>} */ const lanes = new Map();
  targets.forEach((t, i) => {
    const base = t.p.name.split(":")[0];
    lanes.set(base, [...(lanes.get(base) || []), i]);
  });
  await Promise.all([...lanes.values()].map(async (lane) => {
    for (const i of lane) results[i] = await pingOne(targets[i]);
  }));

  return {
    results,
    unavailable,
    // failed counts calls that were sent and failed; notCalled counts rows that never sent a request.
    summary: { ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok && r.called).length, notCalled: results.filter((r) => !r.called).length, unavailable: unavailable.length },
  };
}

module.exports = { runPing, PING_PROMPT };
