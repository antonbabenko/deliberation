"use strict";
/** @typedef {import("./types.js").Provider} Provider */
/** @typedef {import("./types.js").DelegationRequest} DelegationRequest */
/** @typedef {import("./types.js").DelegationResult} DelegationResult */
/** @typedef {import("./types.js").DelegationSuccess} DelegationSuccess */

const { parseReview, settleTruncated } = require("./provider.js");
const loop = require("./consensus-loop.js");
const { NULL_LOGGER } = require("./debug-log.js");
const { safeCallProvenance } = require("./config-history.js");
const { fitToHostBudget, remainingHostBudgetMs, hostBudgetMs, HOST_BUDGET_MIN_MS } = require("./host-budget.js");
const fs = require("node:fs");
const { REVIEW_BLOCK } = require("./review-files.js");
const path = require("node:path");

/** @typedef {import("./debug-log.js").Logger} Logger */

// Drop a peer from the panel after this many CONSECUTIVE FAILED rounds, so one
// chronically-broken model cannot add its full per-call ceiling to every round. The
// constant lives in the loop engine so both drivers break the circuit identically.
const { CIRCUIT_BREAK_AFTER } = loop;

// errorKinds callProvider retries exactly once. See the comment at the retry site.
const RETRY_ONCE_KINDS = new Set(["network", "rate-limit", "empty", "upstream"]);
// Fallback pause before a rate-limit retry when the upstream sent no Retry-After,
// and the ceiling on one it did send (a multi-minute hint would stall the fan-out).
const RATE_LIMIT_DEFAULT_DELAY_MS = 2000;
// Pause before a `network` retry. Without it the retry fired in the SAME millisecond
// as the failure, which cannot help a transport fault and just doubled the log rows
// for a deterministic one. One second is enough for a transient socket/DNS blip and
// stays invisible next to a multi-minute provider call.
const NETWORK_RETRY_DELAY_MS = 1000;
const RATE_LIMIT_MAX_DELAY_MS = 30000;

const sleep = (/** @type {number} */ ms) => new Promise((res) => setTimeout(res, ms));

/**
 * Journal context threaded through a delegation so provider calls and loop
 * transitions can be drawn on the dashboard. Optional everywhere - a missing
 * `trace` (or a missing `trace.journal`) makes every trace* helper below a
 * complete no-op, so behavior with no trace is unchanged (see core/journal.js
 * for the Journal contract itself).
 * @typedef {Object} Trace
 * @property {import("./journal.js").Journal} journal
 * @property {any} [provenance]
 * @property {string} runId
 * @property {("peer"|"arbiter"|"blind"|"single")} [role]
 * @property {number} [round]
 */

// callId = `${provider.name}-${n}`, n from this module-level counter - unique per
// process, cheap, and readable in a raw journal file without a UUID library.
let callSeq = 0;
/** @param {string} providerName @returns {string} */
function nextCallId(providerName) {
  return `${providerName}-${++callSeq}`;
}

/**
 * Emit `call_start` for one provider call. Returns the callId to pair with
 * traceCallEnd. Identity exists even without telemetry or when an emit fails.
 * Never throws.
 * @param {(Trace|undefined)} trace
 * @param {string} providerName
 * @param {DelegationRequest} req
 * @param {Record<string, unknown>} [extra]  request size and effective ceiling (requestSize / ceilingOf)
 * @returns {string}
 */
function traceCallStart(trace, providerName, req, extra) {
  const callId = nextCallId(providerName);
  if (!trace || !trace.journal) return callId;
  try {
    trace.journal.emit(trace.runId, "call_start", {
      callId,
      provider: providerName,
      model: req.model || null,
      role: trace.role,
      round: trace.round,
      timeoutMs: req.timeoutMs,
      reasoningEffort: req.reasoningEffort,
      request: req.prompt,
      settings:req.provenance?.settings, configuredTimeoutMs:req.provenance?.configuredTimeoutMs,
      deadlineAt:req.deadlineAt, limitingReason:req.provenance?.limitingReason,
      ...extra,
    });
    return callId;
  } catch {
    return callId;
  }
}

/**
 * Emit `call_end` for a callId from traceCallStart. No-op when callId is null
 * (no trace, or traceCallStart itself failed). Never throws.
 * @param {(Trace|undefined)} trace
 * @param {(string|null)} callId
 * @param {DelegationResult} r
 * @returns {void}
 */
function traceCallEnd(trace, callId, r) {
  if (!trace || !trace.journal || !callId) return;
  try {
    trace.journal.emit(trace.runId, "call_end", {
      callId,
      provider: r.provider,
      model: r.model,
      ms: r.ms,
      usage: /** @type {any} */ (r).usage,
      isError: r.isError,
      errorKind: r.isError ? /** @type {any} */ (r).errorKind : undefined,
      errorCode: r.isError ? /** @type {any} */ (r).transportCode : undefined,
      cached:r.cached, provenance:r.provenance, reasoningEffort:r.reasoningEffort,
      response: r.isError ? undefined : /** @type {any} */ (r).text,
      message: r.isError ? /** @type {any} */ (r).message : undefined,
    });
  } catch {
    // Journaling must never throw into a delegation.
  }
}

/**
 * Emit a `state` transition event. Never throws.
 * @param {(Trace|undefined)} trace
 * @param {{state:string, round?:number, status?:string, verdicts?:{provider:string, verdict:(string|null), categories:string[]}[]}} fields
 * @returns {void}
 */
function traceState(trace, fields) {
  if (!trace || !trace.journal) return;
  try {
    trace.journal.emit(trace.runId, "state", fields);
  } catch {
    // Journaling must never throw into a delegation.
  }
}

/**
 * Derive a Trace with a specific role (and, in a loop, round) for one call site,
 * or undefined when there is no base trace. Centralizes the cast so a role string
 * built inline (`{...trace, role:"peer"}`) doesn't widen to `string` under strict
 * checkJs.
 * @param {(Trace|undefined)} trace
 * @param {("peer"|"arbiter"|"blind"|"single")} role
 * @param {number} [round]
 * @returns {(Trace|undefined)}
 */
function withRole(trace, role, round) {
  if (!trace) return undefined;
  return { ...trace, role, round: round !== undefined ? round : trace.round };
}

/**
 * One traced direct arbiter call (the blind/adjudicate/revise/verdict legs, which
 * bypass callProvider - no cache, no retry). Always emits call_start/call_end.
 * `onError:"null"` swallows a failure to null (the isolated-leg pattern already
 * used by these call sites); `onError:"throw"` re-throws after tracing, for the
 * one call site (consensus()'s verdict pass) whose own try/catch must still see it.
 * @param {(Trace|undefined)} trace
 * @param {Provider} provider
 * @param {DelegationRequest} req
 * @param {("null"|"throw")} onError
 * @returns {Promise<(DelegationResult|null)>}
 */
async function tracedAsk(trace, provider, req, onError) {
  const context=req.context??'ask',settings=provider.resolveSettings?.({...req,context})||{};
  req = { ...req,...Object.fromEntries(Object.entries(settings).filter(([k,v])=>['model','reasoningEffort','temperature','maxTokens','timeoutMs'].includes(k)&&v!==undefined&&v!=='CLI inherited / unknown')),context,
    provenance:safeCallProvenance({...trace?.provenance,...req.provenance,settings,configuredTimeoutMs:settings.timeoutMs,expert:req.expert,context,role:trace?.role,round:trace?.round}) };
  const started = Date.now();
  const callId = traceCallStart(trace, provider.name, req);
  try {
    const raw = await boundedAsk(provider,req);
    const v={...raw,provenance:{...req.provenance,callId,attemptId:require('node:crypto').randomUUID()}};
    traceCallEnd(trace, callId, v);
    return v;
  } catch (e) {
    const err = /** @type {DelegationResult} */ ({
      provider: provider.name, model: "unknown", isError: true, errorKind: "unknown",
      retryable: false, message: String((e && /** @type {any} */ (e).message) || e), ms: Date.now() - started,
    });
    traceCallEnd(trace, callId, err);
    if (onError === "throw") throw e;
    return null;
  }
}

/**
 * Pause before a rate-limit retry: the upstream's Retry-After when it sent one,
 * else a flat default. Always clamped so one hostile hint cannot stall a fan-out.
 * @param {import("./types.js").DelegationError} r
 * @returns {number}
 */
function retryDelayMs(r) {
  const hint = typeof r.retryAfterMs === "number" && r.retryAfterMs >= 0 ? r.retryAfterMs : RATE_LIMIT_DEFAULT_DELAY_MS;
  return Math.min(hint, RATE_LIMIT_MAX_DELAY_MS);
}

/**
 * Emit one `provider_result` debug event for a settled call. Never throws.
 * @param {Logger} logger
 * @param {string} tool
 * @param {DelegationResult} r
 */
function logProviderResult(logger, tool, r) {
  try {
    logger.logEvent({
      event: "provider_result",
      at: Date.now(),
      tool,
      provider: r.provider,
      model: r.model,
      reasoningEffort: r.reasoningEffort ?? null,
      ms: r.ms,
      isError: r.isError,
      errorKind: r.isError ? r.errorKind : undefined,
      // The transport symbol behind a coarse kind (UND_ERR_HEADERS_TIMEOUT / ENOTFOUND
      // / ECONNRESET). `errorKind` alone made every transport failure look alike, so a
      // 300s undici ceiling and an instant DNS failure were indistinguishable in the
      // log - which is the only place provider health is diagnosed.
      errorCode: r.isError ? r.transportCode : undefined,
      // A failed call keeps its usage when the upstream reported one (an output limit spent on reasoning).
      usage: r.cached ? undefined : r.usage,
      cached:r.cached, ...r.provenance,
    });
  } catch { /* logging must never break a call */ }
  logProblems(logger, tool, r);
}

/**
 * Emit one `problem` event per attachment the voice did not receive and one for a failed
 * call, so a skipped file or an error is on disk even when the host never shows it. Never throws.
 * @param {Logger} logger
 * @param {string} tool
 * @param {DelegationResult} r
 */
function logProblems(logger, tool, r) {
  if (r.cached) return;
  const base = { event: "problem", tool, provider: r.provider, model: r.model, ...(r.provenance ? { runId: r.provenance.runId, configId: r.provenance.configId, callId: r.provenance.callId } : {}) };
  try {
    const notes = /** @type {any} */ (r).fileNotes;
    for (const n of Array.isArray(notes) ? notes : []) {
      logger.logEvent({ ...base, at: Date.now(), kind: "file_not_delivered", path: n && n.path, reason: n && n.reason });
    }
    if (r.isError) {
      // No message: Codex echoes the prompt on stderr, and this log must never hold prompt text.
      logger.logEvent({ ...base, at: Date.now(), kind: "provider_error", errorKind: r.errorKind, errorCode: r.transportCode });
    }
  } catch { /* logging must never break a call */ }
}

/**
 * Return `req` with the orientation bundle attached IFF the provider is file-blind
 * (capabilities.walksFilesystem === false) AND the caller attached no files of its
 * own. Otherwise return `req` unchanged. Shared by callProvider (peers) and the
 * arbiter blind pass so the gate is defined exactly once.
 * `blindFiles` (consensus-step review files, read in memory) go to the same voices AHEAD of
 * orientation, whether or not orientation is on, so a bridge cap drops orientation first.
 * Every entry is tagged with its channel. When review files exist, every voice's prompt also
 * lists their paths: walkers read them from disk, blind voices get the attached text.
 * Fail closed: only walksFilesystem === true counts as a walker for review files; any other
 * provider gets the bytes. The blind note is added only when the bytes are attached (caller
 * files win, so then no note). An orientation file that is also a review file is dropped, so
 * the voice sees the file once, as snapshotted.
 * @param {Provider} provider
 * @param {DelegationRequest} req
 * @param {(import("./types.js").FileRef[]|undefined)} orientationFiles
 * @param {(import("./review-files.js").ReviewBlock[]|undefined)} [blindFiles]
 * @returns {DelegationRequest}
 */
function withOrientation(provider, req, orientationFiles, blindFiles) {
  const caps = provider.capabilities;
  const walker = !!(caps && caps.walksFilesystem === true);
  const blind = !!(caps && caps.walksFilesystem === false);
  const callerFiles = Array.isArray(req.files) && req.files.length > 0;
  const review = Array.isArray(blindFiles) && !walker && !callerFiles ? blindFiles : [];
  // Prepended so the prompt's closing verdict-format instruction stays last.
  if (walker && Array.isArray(blindFiles) && blindFiles.length) req = { ...req, prompt: `${loop.reviewFilesNote(blindFiles.map((b) => b.path), false)}\n\n${req.prompt}` };
  else if (review.length) req = { ...req, prompt: `${loop.reviewFilesNote(review.map((b) => b.path), true)}\n\n${req.prompt}` };
  if (callerFiles) return req;
  // realpath(3) on both sides: it canonicalizes case (macOS, Windows) and every symlink, so any
  // spelling of the same file compares equal.
  const realOf = (/** @type {string|undefined} */ p) => { try { return p ? fs.realpathSync.native(path.isAbsolute(p) ? p : `${req.cwd || process.cwd()}${path.sep}${p}`) : ""; } catch { return ""; } };
  const reviewReals = new Set(review.map((b) => realOf(b.real)));
  /** @type {import("./types.js").FileRef[]} */
  const files = [
    ...review.map((b) => ({ path: b.path, text: b.text, id: b.id, channel: /** @type {const} */ ("review"), [REVIEW_BLOCK]: true })),
    ...(blind && Array.isArray(orientationFiles) ? orientationFiles : [])
      .filter((f) => { const r = reviewReals.size ? realOf(f && f.path) : ""; return !(r && reviewReals.has(r)); })
      .map((f) => ({ ...f, channel: /** @type {const} */ ("orientation") })),
  ];
  return files.length ? { ...req, files } : req;
}

// More attachments than this are not stat'ed one by one: fileBytes is reported unknown.
const MAX_SIZED_FILES = 50;

/**
 * Size of the request as sent: prompt chars and attached file bytes, for the dashboard's
 * size-vs-latency view. A file whose size cannot be known ({dir}, an upload id, a URL, a
 * failed stat, or past the cap) makes fileBytes null - never a partial sum. Never throws.
 * @param {DelegationRequest} req
 * @returns {{promptChars:(number|null), fileCount:number, orientationFiles:number, reviewFiles:number, fileBytes:(number|null)}}
 */
function requestSize(req) {
  const files = Array.isArray(req.files) ? req.files : [];
  /** @type {(number|null)} */
  let bytes = files.length > MAX_SIZED_FILES ? null : 0;
  for (const f of bytes === null ? [] : files) {
    // A review block is sent from memory: its size is its text, not a stat.
    // In-memory size only for a server-made review block; a caller's `text` is never counted.
    if (f && /** @type {any} */ (f)[REVIEW_BLOCK] === true && typeof f.text === "string") { bytes = /** @type {number} */ (bytes) + Buffer.byteLength(f.text); continue; }
    const p = f && /** @type {any} */ (f).path;
    if (typeof p !== "string" || /** @type {any} */ (f).dir !== undefined) { bytes = null; break; }
    try { bytes = /** @type {number} */ (bytes) + fs.statSync(path.resolve(req.cwd || process.cwd(), p)).size; } catch { bytes = null; break; }
  }
  // Review blocks are counted by the server's marker, never by a caller-settable `channel`.
  return { promptChars: typeof req.prompt === "string" ? req.prompt.length : null, fileCount: files.length,
    orientationFiles: files.filter((f) => f && f.channel === "orientation").length, reviewFiles: files.filter((f) => f && /** @type {any} */ (f)[REVIEW_BLOCK] === true).length, fileBytes: bytes };
}

/**
 * The ceiling one attempt actually got, and where it came from. Attributed by ORIGIN, not
 * by which number is smallest: a deadline callProvider built from the provider's own
 * timeout is `own` even after setup time makes it the smaller term. Ties go to the host
 * cap, then to the deadline.
 * @param {{timeoutMs?:number, deadlineAt?:number, hostBudgetRemainingMs?:number}} attemptReq
 * @param {(string|undefined)} deadlineOrigin
 * @param {DelegationRequest} req
 * @returns {Record<string, unknown>}
 */
function ceilingOf(attemptReq, deadlineOrigin, req) {
  const host = attemptReq.hostBudgetRemainingMs ?? Infinity;
  const deadline = attemptReq.deadlineAt === undefined ? Infinity : attemptReq.deadlineAt - Date.now();
  const granted = Math.min(attemptReq.timeoutMs ?? Infinity, deadline, host);
  if (!Number.isFinite(granted)) return { hostCapMs: hostBudgetMs() };
  const ceilingSource = host <= granted ? "host" : deadline <= granted ? deadlineOrigin || "outer" : "own";
  return {
    grantedMs: Math.max(1, Math.round(granted)), hostCapMs: hostBudgetMs(), ceilingSource,
    ...(ceilingSource === "shared" && Array.isArray(req.sharedBy) ? { sharedBy: req.sharedBy, sharedLimitMs: req.sharedLimitMs } : {}),
  };
}

/**
 * One provider call with optional in-session cache + debug logging. On a cache
 * hit, returns the cached SUCCESS instantly (no model call) and still logs the
 * (cached) result so progress output is consistent. Only successes are cached.
 * @param {Provider} provider
 * @param {DelegationRequest} req
 * @param {Logger} logger
 * @param {string} tool
 * @param {(import("./result-cache.js").ResultCache|undefined)} cache
 * @param {(import("./types.js").FileRef[]|undefined)} [orientationFiles]  bundle auto-attached to file-blind providers
 * @param {number} [startedAt]  the tool call's entry time - the clock the host's cap (MCP_TOOL_TIMEOUT) runs on across sequential legs; defaults to this call's own
 * @param {Trace} [trace]  optional journal context; a retry gets its own callId, a cache hit still emits both events (with `ms` from the hit)
 * @param {import("./review-files.js").ReviewBlock[]} [blindFiles]  consensus-step review files, attached in memory to file-blind providers
 * @returns {Promise<DelegationResult>}
 */
async function callProvider(provider, req, logger, tool, cache, orientationFiles, startedAt, trace, blindFiles) {
  const context = req.context ?? (tool === "consensus" || tool === "consensus-step" ? "consensus" : "ask");
  const resolved=provider.resolveSettings?.({...req,context}) || {};
  req = { ...req, ...Object.fromEntries(Object.entries(resolved).filter(([k,v])=>['model','reasoningEffort','temperature','maxTokens','timeoutMs'].includes(k)&&v!==undefined&&v!=='CLI inherited / unknown')), context,tool,
    provenance:safeCallProvenance({...trace?.provenance,...req.provenance,configuredTimeoutMs:req.provenance?.configuredTimeoutMs??resolved.timeoutMs,settings:resolved,expert:req.expert,context,role:trace?.role,round:trace?.round}) };
  // A deadline the caller passed is `outer` unless the fan-out said what set it.
  let deadlineOrigin = req.deadlineAt === undefined ? undefined : req.deadlineOrigin || "outer";
  if(req.deadlineAt===undefined&&typeof req.timeoutMs==='number'){req.deadlineAt=Date.now()+req.timeoutMs;deadlineOrigin="own";}
  // Auto-attach orientation to file-blind providers BEFORE the cache key is computed,
  // so the now-file-bearing request bypasses cache reuse of stale grounding bytes.
  req = withOrientation(provider, req, orientationFiles, blindFiles);
  const size = trace && trace.journal ? requestSize(req) : {};
  // File-bearing requests skip the cache: file CONTENT can change under the same
  // path, and the key only fingerprints the reference, not the bytes. Review files too.
  const useCache = cache && !req.threadId && !(Array.isArray(req.files) && req.files.length) && !(Array.isArray(blindFiles) && blindFiles.length);
  if (useCache) {
    const hit = cache.get(provider.name, req);
    if (hit) {
      const callId=traceCallStart(trace, provider.name, req, size);
      const reused={...hit,provenance:safeCallProvenance({...req.provenance,original:hit.provenance,callId})};
      logProviderResult(logger, tool, reused);
      traceCallEnd(trace, callId, reused);
      return reused;
    }
  }
  const started = Date.now();
  // The clock the host's cap runs on: the TOOL call's entry when the caller passes it
  // (a multi-round consensus loop), else this call's own.
  const capStartedAt = typeof startedAt === "number" ? startedAt : started;
  /** @type {DelegationResult} */
  let r;
  // One ask attempt, cloning files so a provider cannot mutate the caller's refs. Each
  // attempt is stamped with what is LEFT of the host's cap (MCP_TOOL_TIMEOUT): a retry
  // after a 20s failure must not be handed the whole cap again.
  // One traced attempt: call_start, the ask (or a synthesized error on a reject),
  // call_end. A retry below calls this again, getting its own callId pair - the
  // same per-attempt granularity as logProviderResult's own retry logging.
  const attempt = async () => {
    const attemptReq=fitToHostBudget({ ...req, files: req.files ? req.files.map((f) => ({ ...f })) : undefined }, capStartedAt);
    const ceil = ceilingOf(attemptReq, deadlineOrigin, req);
    const ceiling = trace && trace.journal ? ceil : {};
    const granted=Math.min(attemptReq.timeoutMs??Infinity,attemptReq.deadlineAt===undefined?Infinity:attemptReq.deadlineAt-Date.now(),attemptReq.hostBudgetRemainingMs??Infinity);
    if(Number.isFinite(granted))attemptReq.timeoutMs=Math.max(1,granted);
    const callId = traceCallStart(trace, provider.name, attemptReq, { ...size, ...ceiling });
    /** @type {DelegationResult} */
    let res;
    try {
      res = await boundedAsk(provider,attemptReq);
    } catch (e) {
      // A provider that REJECTS (rather than returning an error envelope) must not
      // break the call OR vanish from the log. Synthesize + log a uniform error -
      // `unknown` matches askAll's existing allSettled-rejection fallback vocabulary.
      res = {
        provider: provider.name, model: "unknown", isError: true, errorKind: "unknown",
        retryable: false, message: String((e && /** @type {any} */ (e).message) || e), ms: Date.now() - started,
      };
    }
    // grantedTimeoutMs / ceilingSource: the deadline this attempt ran under and what set it (own timeout, host cap, outer or shared deadline).
    res={...res,provenance:{...req.provenance,callId,attemptId:require('node:crypto').randomUUID(),...(Number.isFinite(granted)?{grantedTimeoutMs:attemptReq.timeoutMs,ceilingSource:ceil.ceilingSource}:{})}};
    traceCallEnd(trace, callId, res);
    return res;
  };
  r = await attempt();
  // Consume `retryable` for the cases that actually self-heal, each exactly ONCE:
  //   network    - pre-response transport failure (connect/DNS/socket, no bytes sent).
  //   rate-limit - a 429; the upstream told us to come back, so honor Retry-After.
  //   empty      - the provider exited clean but returned a stub, not an answer
  //                (e.g. agy printing only a preamble); cheap to redo.
  //   upstream   - a 5xx, or a generation the provider itself aborted mid-stream.
  //                The request was fine; the other side failed.
  // NEVER retry timeout (may have burned tokens / risks the slow-but-good case) or
  // auth/config (won't self-heal). One extra attempt, no exponential backoff.
  if (r.isError && RETRY_ONCE_KINDS.has(r.errorKind)) {
    // Log the FAILED first attempt before retrying. Only the final result is logged
    // below, so without this a retry that succeeds erases every trace of the
    // rate-limit / stub - and the debug log is exactly how provider health is
    // diagnosed. A retried call therefore emits two provider_result rows.
    const delay = r.errorKind === "rate-limit" ? retryDelayMs(r) : r.errorKind === "network" ? NETWORK_RETRY_DELAY_MS : 0;
    // Under a host cap, a retry with no budget left AFTER its backoff is a guaranteed
    // second failure the host would kill first - and a 30s Retry-After at 40s into a
    // 60s cap must not even sleep. Keep the honest first result instead.
    const remaining = remainingHostBudgetMs(capStartedAt);
    if (!req.signal?.aborted && (req.deadlineAt===undefined || req.deadlineAt-Date.now()-delay>0) && (remaining === null || remaining - delay > HOST_BUDGET_MIN_MS)) {
      if (delay) await new Promise(resolve=>{const timer=setTimeout(done,delay);function done(){clearTimeout(timer);req.signal?.removeEventListener("abort",done);resolve(undefined);}req.signal?.addEventListener("abort",done,{once:true});});
      const retryRemaining=remainingHostBudgetMs(capStartedAt);
      if (!req.signal?.aborted && (req.deadlineAt===undefined||req.deadlineAt>Date.now()) && (retryRemaining===null||retryRemaining>HOST_BUDGET_MIN_MS)) {
        logProviderResult(logger, tool, r);
        r = await attempt();
      }
    }
  }
  logProviderResult(logger, tool, r);
  if (useCache) cache.set(provider.name, req, r);
  return r;
}

/** Provider adapters get one remaining absolute budget and a cancellable signal.
 * The race isolates even a broken adapter that ignores cancellation.
 * @param {Provider} provider @param {DelegationRequest} req @returns {Promise<DelegationResult>} */
async function boundedAsk(provider,req) {
  const start=Date.now(), controller=new AbortController();
  const configured=req.timeoutMs;
  const deadline=Math.min(req.deadlineAt??Infinity, start+(configured??Infinity),start+(req.hostBudgetRemainingMs??Infinity));
  const left=deadline-start;
  /** @type {any} */ let timer;
  /** @type {any} */ let finish;
  const stopped=new Promise(resolve=>{finish=()=>{controller.abort();resolve({provider:provider.name,model:req.model||'unknown',isError:true,errorKind:'timeout',retryable:false,message:req.signal?.aborted?'Call cancelled':'Call deadline expired',ms:Date.now()-start});};});
  if(Number.isFinite(left))timer=setTimeout(finish,Math.max(0,left));
  req.signal?.addEventListener('abort',finish,{once:true});
  if(req.signal?.aborted||left<=0)finish();
  try {
    if(controller.signal.aborted)return /** @type {DelegationResult} */ (await stopped);
    return /** @type {DelegationResult} */ (await Promise.race([provider.ask({...req,timeoutMs:req.deadlineAt!==undefined&&Number.isFinite(left)?Math.max(1,left):req.timeoutMs,signal:controller.signal}),stopped]));
  }finally{clearTimeout(timer);req.signal?.removeEventListener('abort',finish);}
}
/**
 * The shared fan-out deadline: the longest selected peer's limit, cut by the caller's
 * deadline and the host cap. Also says which of the three won (ties: host, then outer)
 * and which peer(s) set the longest limit, so a timeout can be traced to a config key.
 * @param {Provider[]} providers @param {DelegationRequest} req @param {number} [startedAt]
 * @returns {{deadlineAt:number, origin:("shared"|"outer"|"host"), sharedBy:string[], sharedLimitMs:number}}
 */
function fanoutDeadline(providers,req,startedAt) {
  const limits=providers.map(p=>p.resolveSettings?.(req)?.timeoutMs??req.timeoutMs??600000);
  const host=remainingHostBudgetMs(startedAt??Date.now());
  const longest=Math.max(1,...limits);
  const now=Date.now(), hostAt=now+(host??Infinity), outerAt=req.deadlineAt??Infinity, sharedAt=now+longest;
  const deadlineAt=Math.min(sharedAt,outerAt,hostAt);
  const origin=hostAt<=deadlineAt?"host":outerAt<=deadlineAt?"outer":"shared";
  return { deadlineAt, origin, sharedBy: providers.filter((_,i)=>limits[i]===longest).map(p=>p.name), sharedLimitMs: longest };
}

/**
 * Fan out ONE request to N providers concurrently. The whole serialization fix:
 * the host harness sees a single tool call, so it cannot stagger the providers.
 * Failures are isolated - the batch never rejects. Each provider is logged AS IT
 * SETTLES (not after the barrier), so the injected logger - file sink and/or live
 * MCP-notification sink - reports per-provider progress during the one call.
 * @param {Provider[]} providers
 * @param {DelegationRequest} req
 * @param {{logger?:Logger, tool?:string, cache?:import("./result-cache.js").ResultCache, orientationFiles?:import("./types.js").FileRef[], startedAt?:number, trace?:Trace, blindFiles?:import("./review-files.js").ReviewBlock[]}} [opts]
 * @returns {Promise<DelegationResult[]>}
 */
async function askAll(providers, req, opts = {}) {
  const logger = opts.logger || NULL_LOGGER;
  const tool = opts.tool || "ask-all";
  const fan=fanoutDeadline(providers,req,opts.startedAt), deadline=fan.deadlineAt;
  const shared=req.timeoutPolicy!=='per-provider';
  const origin=shared?{deadlineOrigin:fan.origin,sharedBy:fan.sharedBy,sharedLimitMs:fan.sharedLimitMs}:{};
  const settled = await Promise.allSettled(
    providers.map((/** @type {Provider} */ p) => callProvider(p, {...req,...origin,deadlineAt:shared?deadline:req.deadlineAt,timeoutMs:shared?Math.max(1,deadline-Date.now()):req.timeoutMs,
      provenance:{...req.provenance,configuredTimeoutMs:p.resolveSettings?.(req)?.timeoutMs,limitingReason:shared?'longest-peer / outer budget':'per-provider'}}, logger, tool, opts.cache, opts.orientationFiles, opts.startedAt, opts.trace, opts.blindFiles))
  );
  return settled.map((s, i) =>
    s.status === "fulfilled"
      ? s.value
      : {
          provider: providers[i].name,
          model: "unknown",
          isError: true,
          errorKind: "unknown",
          retryable: false,
          message: String((s.reason && s.reason.message) || s.reason || "rejected"),
          ms: 0,
        }
  );
}

/**
 * Single-provider call (advisory one-shot). Shared entrypoint for ask-* tools.
 * @param {Provider} provider
 * @param {DelegationRequest} req
 * @param {{logger?:Logger, tool?:string, cache?:import("./result-cache.js").ResultCache, orientationFiles?:import("./types.js").FileRef[], startedAt?:number, trace?:Trace, blindFiles?:import("./review-files.js").ReviewBlock[]}} [opts]
 * @returns {Promise<DelegationResult>}
 */
async function askOne(provider, req, opts = {}) {
  return callProvider(provider, req, opts.logger || NULL_LOGGER, opts.tool || "ask-one", opts.cache, opts.orientationFiles, opts.startedAt, opts.trace, opts.blindFiles);
}

// Per-opinion cap for the arbiter prompt. The arbiter inlines every peer opinion
// into ONE prompt, so worst-case size is (peers x opinion length). Cap each block
// so one rambly model can't blow the arbiter's context or crowd out the others.
// Head AND tail are kept: the review format puts the verdict and bottom line LAST, so a
// head-only cut handed the arbiter a long review's preamble and dropped its conclusion.
const MAX_PEER_OPINION_CHARS = 3000;
const PEER_OPINION_HEAD_CHARS = 1800;
const PEER_OPINION_CUT_MARKER = "\n...[cut]...\n";

/**
 * Cap a peer opinion's text for inlining: first 1800 chars, a marker, the last 1200.
 * @param {string} text
 * @param {string} [suffix]  appended after the cut, inside the same cap (the undelivered-files
 *   line), so it can never push the opinion's closing verdict out of the kept tail
 * @returns {string}
 */
function capPeerOpinion(text, suffix = "") {
  const max = MAX_PEER_OPINION_CHARS - suffix.length;
  if (typeof text !== "string" || text.length <= max) return typeof text === "string" ? text + suffix : text;
  const head = Math.min(PEER_OPINION_HEAD_CHARS, Math.floor(max * 0.6));
  return text.slice(0, head) + PEER_OPINION_CUT_MARKER + text.slice(-(max - head)) + suffix;
}

/**
 * What limited a voice's opinion: attachments its bridge could not deliver, an answer cut off
 * before its end. "" when nothing did. Shown to the arbiter beside the opinion, never as a
 * critical issue.
 * @param {any} r
 * @returns {string}
 */
function voiceNotes(r) {
  const list = require("./review-files.js").undeliveredSummary(r.fileNotes);
  return (list ? `\n(Files not delivered to this voice: ${list})` : "") + (r.truncated ? "\n(This opinion was cut off before its end)" : "");
}

/**
 * Assemble the arbiter prompt from independent opinions for blind cross-review.
 * @param {string} question
 * @param {DelegationSuccess[]} opinions  // successful opinions only (text guaranteed)
 * @returns {string}
 */
function buildArbiterPrompt(question, opinions) {
  // Labels are anonymized (### Opinion N, no provider name) so the arbiter
  // judges substance, not source reputation. The opinions array returned to the
  // caller keeps provider names; only this prompt is anonymized. Each opinion is
  // capped (MAX_PEER_OPINION_CHARS) so the combined prompt stays bounded.
  const blocks = opinions.map((o, i) => `### Opinion ${i + 1}\n${capPeerOpinion(o.text, voiceNotes(o))}`).join("\n\n");
  return [
    "You are the arbiter. Below are independent expert opinions on the same question.",
    "Cross-review them: note where they agree, where they disagree, and which view is best supported.",
    "Then produce ONE synthesized verdict.",
    "",
    `## Original question\n${question}`,
    "",
    `## Opinions\n${blocks}`,
    "",
    "## Your verdict\nBottom line, points of agreement, points of disagreement, final recommendation.",
  ].join("\n");
}

/**
 * Single-round advisory consensus: fan out to all providers, then run ONE arbiter
 * pass over the successful opinions. The arbiter is just another Provider
 * (default: the first in the set).
 *
 * Optional `blindVote`: the arbiter ALSO answers the original question cold (no
 * peer opinions) to produce a `blindVerdict`, fired in PARALLEL with the peer
 * fan-out (no extra round). It reduces the arbiter anchoring on the peers' framing.
 * Failure-isolated: a thrown blind pass yields `blindVerdict:null`, never failing
 * the run. `blindVerdict` is `null` when `blindVote` is off or no arbiter exists.
 * @param {Provider[]} providers
 * @param {DelegationRequest} req
 * @param {{arbiter?:Provider, arbiterInstructions?:string, blindVote?:boolean, logger?:Logger, orientationFiles?:import("./types.js").FileRef[], startedAt?:number, trace?:Trace}} [opts]
 * @returns {Promise<{opinions:DelegationResult[], blindVerdict:(DelegationResult|null), verdict:(DelegationResult|null), error?:string}>}
 */
async function consensus(providers, req, opts = {}) {
  const arbiter = opts.arbiter || providers[0];
  const trace = opts.trace;
  // The host-cap clock: the tool call's entry when the server passes it, else now.
  const startedAt = typeof opts.startedAt === "number" ? opts.startedAt : Date.now();
  // Blind pre-vote runs concurrently with the peer fan-out. It uses the ORIGINAL
  // prompt (no opinions) + the arbiter persona. tracedAsk("null") isolates a
  // blind-pass failure (incl. a synchronous throw) so it can never reject the batch.
  const blindPromise = opts.blindVote && arbiter
    ? (() => {
        traceState(trace, { state: "blind" });
        const blindReq = withOrientation(arbiter, {
          ...req,
          context: "consensus",
          files: req.files ? req.files.map((f) => ({ ...f })) : undefined,
          developerInstructions: opts.arbiterInstructions || req.developerInstructions,
        }, opts.orientationFiles);
        return tracedAsk(withRole(trace, "blind"), arbiter, blindReq, "null");
      })()
    : Promise.resolve(/** @type {DelegationResult|null} */ (null));

  traceState(trace, { state: "peers" });
  const peerTrace = withRole(trace, "peer");
  const [opinions, blindVerdict] = await Promise.all([askAll(providers, req, { logger: opts.logger, tool: "consensus", orientationFiles: opts.orientationFiles, startedAt, trace: peerTrace }), blindPromise]);
  // The union guarantees `text` on the success branch, so `!o.isError` alone
  // narrows each survivor to DelegationSuccess - no `&& o.text` guard needed.
  const ok = /** @type {DelegationSuccess[]} */ (opinions.filter((o) => !o.isError));
  if (!ok.length) return { opinions, blindVerdict, verdict: null, error: "all-providers-failed" };
  if (!arbiter) return { opinions, blindVerdict, verdict: null, error: "no-arbiter" };
  try {
    traceState(trace, { state: "synthesize" });
    // The verdict pass is NOT oriented (unlike the blind pass above): by this
    // point every peer opinion is inlined into buildArbiterPrompt, so a file-blind
    // arbiter is reasoning over peer text, not the cold repo - orientation files
    // would be redundant context. Keep this asymmetry intentional.
    // A second sequential leg: fitted into what the fan-out left of the host's cap.
    const verdict = await tracedAsk(withRole(trace, "arbiter"), arbiter, fitToHostBudget({
      ...req,
      context: "consensus",
      files: req.files ? req.files.map((f) => ({ ...f })) : undefined,
      prompt: buildArbiterPrompt(req.prompt, ok),
      developerInstructions: opts.arbiterInstructions || req.developerInstructions,
    }, startedAt), "throw");
    return { opinions, blindVerdict, verdict };
  } catch {
    return { opinions, blindVerdict, verdict: null, error: "arbiter-failed" };
  }
}

/**
 * Build the per-round adjudication prompt for the provider arbiter. Embeds each
 * peer's verdict + issues verbatim (so the arbiter - and a deterministic test
 * stub - can see dissent), and asks for a single overall verdict.
 * @param {{currentPlan:string}} state
 * @param {Array<{source:string, isError:boolean, verdict:(string|null), criticalIssues:{category:string,description:string}[]}>} results
 * @returns {string}
 */
function buildAdjudicationPrompt(state, results) {
  const peerBlocks = results.map((r) => {
    if (r.isError) return `Peer ${r.source}: ERRORED`;
    const issues = (r.criticalIssues || []).map((/** @type {any} */ i) => `  - [${i.category}] ${i.description}`).join("\n");
    // Cap each peer block (same bound as buildArbiterPrompt): a peer with many
    // long issue descriptions must not blow the arbiter's per-round context.
    return capPeerOpinion(`Peer ${r.source}: ${r.verdict || "UNKNOWN"}${issues ? "\n" + issues : ""}`, voiceNotes(r));
  }).join("\n");
  return [
    "ADJUDICATE the peer reviews below and give ONE overall verdict.",
    `## Plan\n${state.currentPlan}`,
    `## Peer reviews\n${peerBlocks}`,
    "End with **Verdict**: APPROVE | REQUEST_CHANGES | REJECT.",
  ].join("\n\n");
}

/**
 * Build the revision prompt for the provider arbiter when peer reviews dissented.
 * Only non-APPROVE feedback is fed in; asks for ONLY the revised plan back.
 * @param {{currentPlan:string}} state
 * @param {Array<{source:string, isError:boolean, verdict:(string|null), criticalIssues:{category:string,description:string}[]}>} results
 * @returns {string}
 */
function buildRevisionPrompt(state, results) {
  const feedback = results
    .filter((r) => !r.isError && r.verdict !== "APPROVE")
    .flatMap((r) => (r.criticalIssues || []).map((/** @type {any} */ i) => `- [${i.category}] ${i.description}`))
    .join("\n");
  return [
    "REVISE THE PLAN to address the critical issues below. Return ONLY the revised plan.",
    `## Current plan\n${state.currentPlan}`,
    `## Must-fix issues\n${feedback || "(reviewers gave no specific issues; tighten the weakest part)"}`,
  ].join("\n\n");
}

/** A revised plan, or null: half a plan must never replace the plan. */
function revisionText(/** @type {any} */ res) {
  return res && res.truncated ? null : okText(res);
}

/** Resolve a provider reply to non-empty text, or null. */
function okText(/** @type {any} */ res) {
  return res && res.isError === false && typeof res.text === "string" && res.text.trim() ? res.text : null;
}

/**
 * Drive the full multi-round consensus loop to convergence using a PROVIDER
 * arbiter - the non-Claude host path. Shares the exact core/consensus-loop.js
 * state machine the Claude command drives client-side (single source of truth);
 * here the arbiter's blind/adjudication/revision steps are provider calls and
 * the blind pass runs in PARALLEL with the peer fan-out (no interactive stall).
 * Failure-isolated and never rejects: a failed blind pass degrades to a
 * sentinel, a failed adjudication holds the verdict at REQUEST_CHANGES, a failed
 * revision keeps the current plan.
 * @param {Provider[]} providers  peer panel
 * @param {DelegationRequest} req  `prompt` is the initial plan
 * @param {{arbiter?:Provider, maxRounds?:number, maxWallMs?:number, quorumFloor?:number, blindVote?:boolean, now?:()=>number, logger?:Logger, orientationFiles?:import("./types.js").FileRef[], startedAt?:number, trace?:Trace}} [opts]
 * @returns {Promise<{converged:boolean, verdict:(string|null), confidence:string, finalReport?:string, rounds:any[], opinions:any[], error?:string, stopReason?:string}>}
 */
async function runToConvergence(providers, req, opts = {}) {
  const arbiter = opts.arbiter;
  const trace = opts.trace;
  // The blind pass is recorded on the round, never read by the convergence rule or the
  // arbiter prompts, so it is one arbiter call per round bought for the record alone.
  // Off unless consensus.blindVote asks for it (same key the single-shot path honors).
  const blindVote = opts.blindVote === true;
  const logger = opts.logger || NULL_LOGGER;
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const maxWallMs = typeof opts.maxWallMs === "number" && opts.maxWallMs > 0 ? opts.maxWallMs : null;
  const configuredQuorum = Number.isInteger(opts.quorumFloor) && /** @type {number} */ (opts.quorumFloor) >= 1
    ? /** @type {number} */ (opts.quorumFloor)
    : loop.DEFAULT_QUORUM_FLOOR;
  const quorumFloor = Math.max(1, Math.min(providers.length, configuredQuorum));
  const startedAt = now();
  if(maxWallMs!==null)req={...req,deadlineAt:Math.min(req.deadlineAt??Infinity,Date.now()+maxWallMs)};
  // The host-cap clock is always the real one (opts.now is a test seam for maxWallMs):
  // the tool call's entry when the server passes it, else now.
  const capStartedAt = typeof opts.startedAt === "number" ? opts.startedAt : Date.now();
  /** @type {(string|null)} */
  let stopReason = null;
  let activeProviders = providers;
  if (!arbiter) return { converged: false, verdict: null, confidence: "none", rounds: [], opinions: [], error: "no-arbiter" };

  let state = loop.initConsensusLoop({
    plan: typeof req.prompt === "string" ? req.prompt : "",
    maxRounds: opts.maxRounds,
    quorumFloor,
    expert: req.expert,
    arbiterMode: "provider",
  });
  /** @type {any[]} */
  let lastResults = [];

  // Top-level guard: a synchronous throw from a malformed provider (e.g. askAll's
  // map building) or any state-machine transition must NOT reject - the loop is
  // failure-isolated. Return a structured error with whatever we have so far.
  try {
    while (state.status !== "converged" && state.status !== "unresolved") {
      // Budget gates STARTING a round; it never interrupts the in-flight fan-out
      // below, so a legitimately slow peer answer is always collected in full.
      if (maxWallMs !== null && now() - startedAt >= maxWallMs) { stopReason = "budget-exhausted"; break; }
      // Same gate for the HOST's cap: once it is spent, every further leg would only get
      // the 1s floor - a guaranteed failure that still costs the margin. Stop instead.
      const hostLeft = remainingHostBudgetMs(capStartedAt);
      if (hostLeft !== null && hostLeft <= HOST_BUDGET_MIN_MS) { stopReason = "budget-exhausted"; break; }
      // Distinguish "the breaker emptied the panel" from "there was never a panel" -
      // the same distinction the host-driven driver makes, so the two agree.
      if (!activeProviders.length) { stopReason = providers.length ? "all-providers-circuit-broken" : "no-providers"; break; }
      if (activeProviders.length < quorumFloor) { stopReason = "quorum-lost"; break; }
      const { peerPrompt, blindPrompt } = loop.prepareRound(state);
      // Blind pass runs concurrently with the peer fan-out; isolate its failure.
      const roundNo = state.round;
      const blindTrace = withRole(trace, "blind", roundNo);
      const peerTrace = withRole(trace, "peer", roundNo);
      // Phase states fire on ENTRY (before the legs they describe run), matching
      // consensus()'s style, so a live UI shows the running phase during a
      // multi-minute fan-out rather than only after it settles.
      if (blindVote) traceState(trace, { state: "blind", round: roundNo, status: state.status });
      traceState(trace, { state: "peers", round: roundNo, status: state.status });
      const [blindRes, peerResults] = await Promise.all([
        blindVote
          ? tracedAsk(blindTrace, arbiter, fitToHostBudget(withOrientation(arbiter, { ...req, context: "consensus", prompt: blindPrompt }, opts.orientationFiles), capStartedAt), "null")
          : Promise.resolve(/** @type {DelegationResult|null} */ (null)),
        // Later rounds run on the SAME cap clock as round one - a fresh clock per fan-out
        // would hand round two the whole cap again.
        askAll(activeProviders, { ...req, context: "consensus", prompt: peerPrompt,deadlineAt:maxWallMs===null?req.deadlineAt:Math.min(req.deadlineAt??Infinity,Date.now()+maxWallMs-(now()-startedAt)) }, { logger, tool: "consensus", orientationFiles: opts.orientationFiles, startedAt: capStartedAt, trace: peerTrace }),
      ]);
      state = loop.recordBlindVerdict(state, okText(blindRes) || (blindVote ? "(blind pass unavailable)" : "(blind pass disabled)"));

      lastResults = peerResults.map(settleTruncated).map((r) =>
        r.isError
          ? { source: r.provider, model:r.model, reasoningEffort:r.reasoningEffort, provenance:r.provenance, cached:r.cached, ms:r.ms, isError: true, errorKind: r.errorKind, verdict: null, criticalIssues: [] }
          // parseReview spread FIRST so the explicit structural fields always win.
          : { ...parseReview(typeof r.text === "string" ? r.text : "", r.truncated), source: r.provider, model:r.model, reasoningEffort:r.reasoningEffort, provenance:r.provenance, cached:r.cached, isError: false, ms: r.ms,
            ...(r.truncated ? { truncated: true } : {}), ...(r.fileNotes && r.fileNotes.length ? { fileNotes: r.fileNotes } : {}) }
      );
      state = loop.addOpinions(state, lastResults);
      // Per-peer verdicts, attached to the "adjudicate" entry below (categories only -
      // never issue descriptions, which are content).
      const verdicts = lastResults.map((r) => ({
        provider: r.source,
        verdict: r.verdict,
        categories: (r.criticalIssues || []).map((/** @type {any} */ ci) => ci.category),
      }));

      // Trim the panel for the next round. `addOpinions` already folded this round's
      // results into state.errorStreak, so the breaker reads the same state the
      // host-driven driver does - one rule, two drivers.
      const tripped = new Set(loop.trippedProviders(state.errorStreak, CIRCUIT_BREAK_AFTER));
      activeProviders = providers.filter((p) => !tripped.has(p.name));

      // Peer dissent => this round CANNOT converge (checkConvergence requires every
      // responding peer to APPROVE), so the revision is GUARANTEED needed: overlap it
      // with adjudication for free. All-approve => the round may converge, so do NOT
      // speculate a revision we might discard. Net: same arbiter-call COUNT as the
      // serial loop in every outcome, one serial leg saved per dissent (non-final) round.
      //
      // CONTRACT this parallelization relies on (revert to serial if either breaks):
      //   1. buildRevisionPrompt depends only on state.currentPlan + the peer results,
      //      NOT on the arbiter's adjudicated verdict.
      //   2. loop.submitAdjudication does not mutate state.currentPlan, so the revision
      //      prompt is identical whether built before or after adjudication.
      const peerDissent = lastResults.some((r) => !r.isError && r.verdict !== "APPROVE");
      // Isolate a whole arbiter branch (ask + parse) so neither a synchronous throw, a
      // rejected ask, nor a parse fault can reject Promise.all - matching the per-call
      // try/catch scope of the serial version and the blind-pass wrapper above. The
      // adjudication/revision passes are intentionally NOT oriented (unlike the blind
      // pass): the arbiter reasons over inlined peer text, not the cold repo.
      // Every arbiter leg after the fan-out is fitted into what is left of the host's cap.
      const arbiterTrace = withRole(trace, "arbiter", roundNo);
      const askIsolated = (/** @type {string} */ prompt) =>
        tracedAsk(arbiterTrace, arbiter, fitToHostBudget({ ...req, context: "consensus", prompt }, capStartedAt), "null");
      /** @param {(DelegationResult|null)} res @returns {"APPROVE"|"REQUEST_CHANGES"|"REJECT"} */
      const verdictFrom = (res) => {
        const t = okText(res);
        if (!t) return "REQUEST_CHANGES"; // null/empty -> hold (the serial default)
        try { return parseReview(t, /** @type {any} */ (res).truncated).verdict || "REQUEST_CHANGES"; } catch { return "REQUEST_CHANGES"; }
      };

      /** @type {"APPROVE"|"REQUEST_CHANGES"|"REJECT"} */
      let hostVerdict;
      /** @type {(string|null)} */
      let revised = null;

      if (peerDissent) {
        traceState(trace, { state: "adjudicate", round: roundNo, status: state.status, verdicts });
        traceState(trace, { state: "revise", round: roundNo, status: state.status });
        const [adjudicateRes, reviseRes] = await Promise.all([
          askIsolated(buildAdjudicationPrompt(state, lastResults)),
          askIsolated(buildRevisionPrompt(state, lastResults)),
        ]);
        hostVerdict = verdictFrom(adjudicateRes);
        revised = revisionText(reviseRes);
      } else {
        traceState(trace, { state: "adjudicate", round: roundNo, status: state.status, verdicts });
        const adjudicateRes = await askIsolated(buildAdjudicationPrompt(state, lastResults));
        hostVerdict = verdictFrom(adjudicateRes);
      }

      // Every issue a dissenting peer raised is handed to the revision prompt, so record
      // each as accepted: the next round's digest then lists them as addressed instead of
      // showing an empty round, which made peers repeat the same issue.
      const decisions = lastResults
        .filter((r) => !r.isError && r.verdict !== "APPROVE")
        .flatMap((r) => (r.criticalIssues || []).map((/** @type {any} */ i) => ({ source: r.source, category: i.category, description: i.description, action: /** @type {const} */ ("accept") })));
      state = loop.submitAdjudication(state, { verdict: hostVerdict, decisions });
      if (state.status === "converged") traceState(trace, { state: "converged", round: roundNo, status: state.status });
      try {
        logger.logEvent({
          event: "round", at: Date.now(), tool: "consensus", round: roundNo,
          verdict: hostVerdict, converged: state.status === "converged",
          blindVerdict: okText(blindRes) ? "(recorded)" : null,
          voices: lastResults.length,
        });
      } catch { /* logging must never break the loop */ }
      if (state.status === "converged") break;

      if (!peerDissent) {
        // Rare: all peers APPROVED but the arbiter blocked -> revise now (serial; there
        // was nothing to overlap, since convergence was still possible at fan-out time).
        // The peerDissent branch above already emitted "revise" on entry; this is the
        // other path into a revision leg, so it gets its own entry here.
        traceState(trace, { state: "revise", round: roundNo, status: state.status });
        revised = revisionText(await askIsolated(buildRevisionPrompt(state, lastResults)));
      }
      // A failed revision leg must not advance: the next round would send the SAME plan to
      // every peer and buy the same dissent again. Stop with a named reason instead.
      if (revised === null) { stopReason = "arbiter-revision-failed"; break; }
      // No diffSummary: summarizePlanDiff then reports the line counts, so later rounds'
      // digests say what changed rather than a fixed label.
      state = loop.submitRevision(state, revised);
      if (state.status === "unresolved") traceState(trace, { state: "unresolved", round: roundNo, status: state.status });
    }
  } catch (e) {
    return {
      converged: false,
      verdict: null,
      confidence: "none",
      rounds: state.history,
      opinions: lastResults,
      error: `loop-failed: ${String((e && /** @type {any} */ (e).message) || e)}`,
    };
  }

  const history = Array.isArray(state.history) ? state.history : [];
  const effectiveState = stopReason
    ? {
        ...state,
        status: /** @type {const} */ ("unresolved"),
        round: Math.max(1, history.length || state.round),
      }
    : state;
  const { finalReport, confidence } = loop.finalize(effectiveState);
  return {
    converged: state.status === "converged",
    verdict: state.hostVerdict ? state.hostVerdict.verdict : null,
    confidence,
    finalReport,
    rounds: state.history,
    opinions: lastResults,
    ...(stopReason ? { stopReason } : {}),
  };
}

module.exports = { boundedAsk, fanoutDeadline, askAll, askOne, consensus, buildArbiterPrompt, buildAdjudicationPrompt, runToConvergence };
