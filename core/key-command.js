"use strict";
// Runs a user-configured program that prints an API key, for keys that expire while the
// server runs (short-term Bedrock keys). The key lives in memory only.
const { execFile } = require("node:child_process");
const os = require("node:os");

const KEY_COMMAND_TIMEOUT_MS = 30_000;
const KEY_COMMAND_MAX_BYTES = 64 * 1024;
const MAX_STDERR_CHARS = 300;

/** An auth error (classified like a missing key). @param {string} why */
function keyError(why) {
  const e = /** @type {any} */ (new Error(`apiKeyCommand ${why}`));
  e.code = "missing-auth";
  return e;
}

/**
 * Run argv without a shell and resolve its stdout. The working directory is the home
 * directory, not the server's: that is often a repo under review, where `python -c` or a
 * relative path would load the repo's own files. A failure reports the exit code and the last
 * stderr line, never stdout, which may hold a key.
 * @param {string[]} argv
 * @returns {Promise<string>}
 */
function runArgv([file, ...args]) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: os.homedir(), timeout: KEY_COMMAND_TIMEOUT_MS, maxBuffer: KEY_COMMAND_MAX_BYTES, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = err.killed ? `stopped after ${KEY_COMMAND_TIMEOUT_MS / 1000}s or too much output` : typeof err.code === "number" ? `exit code ${err.code}` : String(err.code || err.signal || "unknown error");
      const detail = String(stderr || "").trim().split(/\r?\n/).pop() || "";
      reject(keyError(`failed (${why})${detail ? `: ${detail.slice(0, MAX_STDERR_CHARS)}` : ""}`));
    });
  });
}

/**
 * @typedef {Object} KeyCommand
 * @property {(rejected?: string) => Promise<string>} get  the current key; runs the program when
 *   there is none yet, or when the current one is `rejected` (the key the endpoint refused)
 */

/**
 * @param {string[]} argv
 * @param {{run?: (argv: string[]) => Promise<string>}} [opts]  run: test seam
 * @returns {KeyCommand}
 */
function makeKeyCommand(argv, { run = runArgv } = {}) {
  let key = "";
  /** @type {(Promise<string>|null)} */ let inflight = null;
  const fetchKey = async () => {
    const out = (await run(argv)).trim();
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
