"use strict";
// Runs a user-configured program that prints an API key, for keys that expire while the
// server runs (short-term Bedrock keys). The key lives in memory only.
const { execFile } = require("node:child_process");
const os = require("node:os");

const KEY_COMMAND_TIMEOUT_MS = 30_000;
const KEY_COMMAND_MAX_BYTES = 64 * 1024;

/** An auth error (classified like a missing key). @param {string} why */
function keyError(why) {
  const e = /** @type {any} */ (new Error(`apiKeyCommand ${why}`));
  e.code = "missing-auth";
  return e;
}

/**
 * Run argv without a shell and resolve its stdout. The working directory is the home
 * directory, not the server's: that is often a repo under review, where `python -c` or a
 * relative path would load the repo's own files. A failure reports the exit code only: the
 * program's output and its arguments can hold a secret, and the message reaches the host.
 * @param {string[]} argv
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function runArgv([file, ...args], timeoutMs) {
  return new Promise((resolve, reject) => {
    const fail = (/** @type {string} */ why) => reject(keyError(`failed (${why}); run it in a terminal to see why (often an expired AWS login)`));
    try {
      // SIGKILL: a program that ignores SIGTERM would leave every later call waiting on this run.
      execFile(file, args, { cwd: os.homedir(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: KEY_COMMAND_MAX_BYTES, windowsHide: true }, (err, stdout) => {
        if (!err) return resolve(stdout);
        fail(err.killed ? `stopped after ${timeoutMs / 1000}s or too much output` : typeof err.code === "number" ? `exit code ${err.code}` : String(err.code || err.signal || "unknown error"));
      });
    } catch (e) {
      // A bad argument (a NUL byte) throws here, with the argument in the message: report the code only.
      fail(String((e && /** @type {any} */ (e).code) || "could not start"));
    }
  });
}

/**
 * @typedef {Object} KeyCommand
 * @property {(rejected?: string) => Promise<string>} get  the current key; runs the program when
 *   there is none yet, or when the current one is `rejected` (the key the endpoint refused)
 */

/**
 * @param {string[]} argv
 * @param {{run?: (argv: string[], timeoutMs: number) => Promise<string>, timeoutMs?: number}} [opts]  test seams
 * @returns {KeyCommand}
 */
function makeKeyCommand(argv, { run = runArgv, timeoutMs = KEY_COMMAND_TIMEOUT_MS } = {}) {
  let key = "";
  /** @type {(Promise<string>|null)} */ let inflight = null;
  const fetchKey = async () => {
    const out = (await run(argv, timeoutMs)).trim();
    if (!out) throw keyError("printed no key");
    // The key becomes an HTTP header value: a banner or a second line is a setup mistake.
    if (/\s/.test(out)) throw keyError("printed more than one word; it must print only the key");
    key = out;
    return out;
  };
  return {
    async get(rejected) {
      if (inflight) return inflight;
      if (key && key !== rejected) return key;
      inflight = fetchKey().finally(() => { inflight = null; });
      return inflight;
    },
  };
}

module.exports = { makeKeyCommand };
