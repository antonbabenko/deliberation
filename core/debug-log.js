"use strict";

/**
 * core/debug-log.js - the universal, host-neutral debug-logging seam.
 *
 * Core emits structured events at the SOURCE (right after each provider call
 * resolves, and per consensus round) to an injected `Logger`. Core knows nothing
 * about the filesystem or MCP: by default it holds `NULL_LOGGER` (a no-op), so
 * nothing is written unless a host injects a real sink. This is the single seam
 * that serves BOTH the file sink (this module's `createFileLogger`) and the live
 * MCP-notification sink (wired by `server/mcp`), and it works identically for the
 * Claude host-arbiter path and the in-core `runToConvergence` (non-Claude) path.
 *
 * Privacy contract: events carry latency, token counts, reasoning effort, and
 * voting/approval OUTCOMES (verdict, category, counts) - NEVER prompt/response
 * text and NEVER free-text issue descriptions (those are response-derived).
 */

/**
 * One debug event. All fields optional except `event` + `at`; a record only
 * carries the fields relevant to its event kind.
 * @typedef {Object} DebugEvent
 * @property {any} [configId]
 * @property {any} [activationId]
 * @property {any} [runtimeId]
 * @property {any} [runId]
 * @property {any} [runStartedAt]
 * @property {boolean} [cached]
 * @property {string} event  // "provider_result" | "round" | "dispatch_start" | ...
 * @property {number} at     // epoch ms (injected by the caller; core has no clock policy)
 * @property {string} [tool] // "ask-all" | "ask-one" | "consensus"
 * @property {string} [provider]
 * @property {string} [model]
 * @property {(string|null)} [reasoningEffort]
 * @property {number} [ms]
 * @property {boolean} [isError]
 * @property {string} [errorKind]
 * @property {{promptTokens?:number, completionTokens?:number, totalTokens?:number}} [usage]
 * @property {number} [round]
 * @property {(string|null)} [verdict]
 * @property {(string|null)} [blindVerdict]
 * @property {boolean} [converged]
 * @property {number} [acceptedCritical]
 * @property {number} [voices]
 * @property {string} [errorCode]      // sanitized failure kind (errno or "write_failed") - NEVER err.message
 * @property {string} [loopSessionId]  // ephemeral consensus-step loop id, for failure correlation only
 * @property {string} [kind]     // "problem" events only: "file_not_delivered" | "provider_error"
 * @property {string} [path]     // "problem" events only: the attachment path as the caller gave it
 * @property {string} [reason]   // "problem" events only: why the bridge did not deliver it
 */

/**
 * The logger contract a host injects. `logEvent` must NEVER throw (a logging
 * failure must not fail a delegation) and must be cheap when disabled.
 * @typedef {Object} Logger
 * @property {(event: DebugEvent) => void} logEvent
 */

/** The no-op logger. Core defaults to this, so logging is off unless injected. */
const NULL_LOGGER = Object.freeze({ logEvent(/** @type {DebugEvent} */ _event) {} });

/**
 * The exact whitelist of keys a debug record may carry. Anything outside this set
 * (e.g. prompt/response text, issue descriptions) is dropped before writing, so a
 * sink can never leak content even if a caller over-populates an event.
 */
const ALLOWED_KEYS = Object.freeze([
  "event", "at", "tool", "provider", "model", "reasoningEffort", "ms", "isError",
  "errorKind", "usage", "round", "verdict", "blindVerdict", "converged",
  "acceptedCritical", "voices", "errorCode", "loopSessionId",
  "configId","activationId","runtimeId","runId","runStartedAt","callId","attemptId","cached","settings","expert","context","role","configuredTimeoutMs","limitingReason",
]);

/**
 * Project an event onto the allowed-key whitelist. Defensive: guarantees no
 * content key is ever serialized, regardless of what the caller passed.
 * @param {DebugEvent} event
 * @returns {Record<string, unknown>}
 */
function sanitizeEvent(event) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!event || typeof event !== "object") return out;
  for (const k of ALLOWED_KEYS) {
    const v = /** @type {Record<string, unknown>} */ (event)[k];
    if (v !== undefined) out[k] = v;
  }
  if(out.settings)out.settings=require('./config-history.js').safeCallProvenance({settings:out.settings}).settings;
  return out;
}

/**
 * A file-backed logger sink. Appends one compact JSON line per event to `path`.
 * Failure-isolated: any fs error is swallowed (debug logging must never break a
 * call). Uses the Node `fs` builtin only - no runtime dependency, so the "zero
 * runtime deps" rule for core holds; a host that does not want local files simply
 * never calls this factory.
 * @param {string} path  absolute path to the JSONL file
 * @returns {Logger}
 */
function createFileLogger(path) {
  const fs = require("node:fs");
  return {
    logEvent(event) {
      // Problem events go to the problems log only; the metrics log keeps its own shape.
      if (event && event.event === "problem") return;
      try {
        fs.appendFileSync(path, JSON.stringify(sanitizeEvent(event)) + "\n");
      } catch {
        // Never throw from logging.
      }
    },
  };
}

/**
 * Compose several sinks into one logger; an event fans out to each. A throwing
 * sink is isolated so it cannot break the others or the caller.
 * @param {Logger[]} sinks
 * @returns {Logger}
 */
function composeLoggers(sinks) {
  const real = (Array.isArray(sinks) ? sinks : []).filter((s) => s && typeof s.logEvent === "function");
  if (!real.length) return NULL_LOGGER;
  if (real.length === 1) return real[0];
  return {
    logEvent(event) {
      for (const s of real) {
        try { s.logEvent(event); } catch { /* isolate a bad sink */ }
      }
    },
  };
}

/**
 * Keys a problems-log record may carry. Unlike the metrics log it names the file that was not
 * delivered and why. It carries no provider error text: Codex echoes the prompt on stderr, so
 * a message could hold prompt text no secret scrubber would catch.
 */
const PROBLEM_KEYS = Object.freeze([
  "event", "at", "kind", "tool", "provider", "model", "path", "reason", "errorKind", "errorCode",
  "runId", "configId", "callId",
]);

/**
 * A file sink for `problem` events only (`debug.problems`): one JSON line per attachment a
 * voice did not receive and per failed provider call (kind and code only). Other events are
 * ignored. Never throws.
 * @param {string} path  absolute path to the JSONL problems log
 * @returns {Logger}
 */
function createProblemLogger(path) {
  const fs = require("node:fs");
  return {
    logEvent(event) {
      if (!event || event.event !== "problem") return;
      try {
        /** @type {Record<string, unknown>} */
        const out = {};
        const src = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (event));
        for (const k of PROBLEM_KEYS) if (src[k] !== undefined) out[k] = src[k];
        fs.mkdirSync(require("node:path").dirname(path), { recursive: true, mode: 0o700 });
        // One descriptor for check, tighten and write, so a file swapped in between cannot get
        // the line. O_NONBLOCK keeps a FIFO from hanging the open; anything but a regular file
        // is skipped. `mode` applies only on creation, so an existing (or rotated) file open to
        // group or others is tightened first; if that fails, the line is not written.
        const c = fs.constants;
        const fd = fs.openSync(path, c.O_WRONLY | c.O_APPEND | c.O_CREAT | (c.O_NONBLOCK || 0), 0o600);
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile()) return;
          if (process.platform !== "win32" && (st.mode & 0o077)) fs.fchmodSync(fd, 0o600);
          fs.writeSync(fd, JSON.stringify(out) + "\n");
        } finally { fs.closeSync(fd); }
      } catch {
        // Never throw from logging.
      }
    },
  };
}

module.exports = { NULL_LOGGER, createFileLogger, createProblemLogger, composeLoggers, sanitizeEvent, ALLOWED_KEYS, PROBLEM_KEYS };
