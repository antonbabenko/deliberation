"use strict";
/**
 * core/review-files.js - the files under review on a consensus-step loop.
 *
 * The host passes root-relative paths at init. Every dispatch_peers snapshots them here,
 * BEFORE the fan-out, so each file-blind voice in a round gets the same bytes and no bridge
 * ever reopens a review path. Each read is hardened against a path that changes between the
 * check and the open (symlink swap, FIFO, growth): see readReviewFile. Node 18 has no
 * openat/O_BENEATH, so a swap of an intermediate directory between realpath and open is only
 * caught where /proc/self/fd exists; elsewhere it is a residual race (TECHNICAL.md).
 */
const fs = require("node:fs");
const path = require("node:path");

const MAX_REVIEW_FILES = 20;
// Marks a files entry the server built from a review snapshot. Bridges honour an entry's
// in-memory `text` only when it carries this key: a Symbol cannot arrive through JSON-RPC, so
// a caller cannot label made-up bytes as a local file.
const REVIEW_BLOCK = Symbol("deliberation.reviewBlock");
const PER_FILE_CAP = 256 * 1024;
const TOTAL_CAP = 1024 * 1024;

/**
 * One file as read for one dispatch.
 * @typedef {Object} ReviewBlock
 * @property {string} id     stable per path: `review:<relative path>`
 * @property {string} path   root-relative path
 * @property {string} real   absolute real path (server-side only; never sent to a provider)
 * @property {string} text   the file content (valid UTF-8, no NUL)
 * @property {number} bytes
 */

/**
 * Test seams. Each runs at one point of readReviewFile so a test can swap, grow or
 * short-read a file there. All null in production.
 * @type {{afterResolve:((real:string)=>void)|null, afterFstat:((real:string)=>void)|null, readSync:((fd:number, buf:Buffer, off:number, len:number)=>number)|null}}
 */
const hooks = { afterResolve: null, afterFstat: null, readSync: null };

class ReviewFileError extends Error {
  /** @param {string} reason */
  constructor(reason) { super(reason); this.reason = reason; }
}

/** @param {string} root @param {string} real @returns {boolean} */
function inside(root, real) {
  const rel = path.relative(root, real);
  return rel !== "" && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..";
}

/**
 * realpath + containment. Resolves against `root`, never process.cwd().
 * @param {string} root  already realpath'd
 * @param {string} p
 * @returns {string} the real path
 */
function resolveInRoot(root, p) {
  let real;
  try { real = fs.realpathSync(path.resolve(root, p)); } catch (e) { throw new ReviewFileError(`not found (${/** @type {any} */ (e).code || "error"})`); }
  if (!inside(root, real)) throw new ReviewFileError("outside the review root");
  return real;
}

/** @param {number} flag @returns {number} */
const flagIf = (flag) => (typeof flag === "number" ? flag : 0);

/**
 * Read one review file under `root` with at most `budget` bytes (the rest of the aggregate).
 * Rejects (throws ReviewFileError) on anything but a regular, contained, unchanged, text file.
 * @param {string} root  realpath'd review root
 * @param {string} rel   root-relative path
 * @param {number} budget
 * @returns {ReviewBlock}
 */
function readReviewFile(root, rel, budget) {
  const real = resolveInRoot(root, rel);
  if (hooks.afterResolve) hooks.afterResolve(real);
  const c = fs.constants;
  let fd;
  try { fd = fs.openSync(real, c.O_RDONLY | flagIf(c.O_NONBLOCK) | flagIf(/** @type {any} */ (c).O_NOFOLLOW)); }
  catch (e) { throw new ReviewFileError(`open failed (${/** @type {any} */ (e).code || "error"})`); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ReviewFileError("not a regular file");
    let now;
    try { now = fs.statSync(real); } catch { throw new ReviewFileError("changed during open"); }
    if (now.dev !== st.dev || now.ino !== st.ino) throw new ReviewFileError("changed during open");
    let again;
    try { again = resolveInRoot(root, rel); } catch { throw new ReviewFileError("changed during open"); }
    if (again !== real) throw new ReviewFileError("changed during open");
    const procFd = `/proc/self/fd/${fd}`;
    if (fs.existsSync(procFd)) {
      let viaFd = "";
      try { viaFd = fs.realpathSync(procFd); } catch { /* compared below */ }
      if (viaFd !== real) throw new ReviewFileError("changed during open");
    }
    if (hooks.afterFstat) hooks.afterFstat(real);
    const cap = Math.min(PER_FILE_CAP, Math.max(0, budget));
    const buf = Buffer.alloc(cap + 1);
    const read = hooks.readSync || ((/** @type {number} */ f, /** @type {Buffer} */ b, /** @type {number} */ o, /** @type {number} */ l) => fs.readSync(f, b, o, l, null));
    let off = 0;
    for (;;) {
      const n = read(fd, buf, off, cap + 1 - off);
      if (n === 0) break;
      off += n;
      if (off > cap) throw new ReviewFileError(cap < PER_FILE_CAP ? `over the ${TOTAL_CAP}-byte total` : `over the ${PER_FILE_CAP}-byte per-file cap`);
    }
    if (off !== st.size) throw new ReviewFileError("changed during read");
    const data = buf.subarray(0, off);
    if (data.includes(0) || !Buffer.from(data.toString("utf8"), "utf8").equals(data)) throw new ReviewFileError("binary (NUL byte or invalid UTF-8)");
    return { id: `review:${rel}`, path: rel, real, text: data.toString("utf8"), bytes: off };
  } finally {
    fs.closeSync(fd);
  }
}

const SUMMARY_MAX_PATHS = 5;
const SUMMARY_MAX_REASON = 80;
const SUMMARY_MAX_PATH = 120;

/**
 * A bounded one-line list of undelivered attachments: at most 5 entries, each reason cut
 * to 80 chars, then "and N more". "" when there are none. Shared by the arbiter prompts and
 * the standalone tools' reply text, so neither can grow without bound.
 * @param {unknown} notes  fileNotes rows ({path, reason?})
 * @returns {string}
 */
function undeliveredSummary(notes) {
  if (!Array.isArray(notes) || !notes.length) return "";
  const flat = (/** @type {unknown} */ v) => String(v == null ? "" : v).replace(/[\r\n]+/g, " ");
  const cut = (/** @type {unknown} */ r) => { const t = flat(r); return t.length > SUMMARY_MAX_REASON ? `${t.slice(0, SUMMARY_MAX_REASON)}...` : t; };
  // Paths keep both ends (the directory and the file name); the middle becomes "...".
  const cutPath = (/** @type {unknown} */ p) => { const t = flat(p); const h = Math.floor((SUMMARY_MAX_PATH - 3) / 2); return t.length > SUMMARY_MAX_PATH ? `${t.slice(0, h)}...${t.slice(-h)}` : t; };
  const shown = notes.slice(0, SUMMARY_MAX_PATHS).map((n) => `${cutPath(n && n.path)}${n && n.reason ? ` (${cut(n.reason)})` : ""}`);
  const more = notes.length - shown.length;
  return shown.join(", ") + (more > 0 ? `, and ${more} more` : "");
}

/**
 * Check the init `files` argument: exactly `{path}` entries, non-empty, at most 20.
 * @param {unknown} files
 * @returns {{error:string, detail:string}|{paths:string[]}}
 */
function parseFilesArg(files) {
  if (!Array.isArray(files)) return { error: "invalid-files", detail: "files must be an array of {path} entries" };
  if (files.length > MAX_REVIEW_FILES) return { error: "invalid-files", detail: `at most ${MAX_REVIEW_FILES} files` };
  /** @type {string[]} */ const paths = [];
  for (const f of files) {
    const keys = f && typeof f === "object" && !Array.isArray(f) ? Object.keys(f) : [];
    if (keys.length !== 1 || keys[0] !== "path") return { error: "invalid-files", detail: "each files entry must be exactly {path} (no dir, include/exclude, headBytes, mode, file_id or file_url)" };
    if (typeof f.path !== "string" || !f.path) return { error: "invalid-files", detail: "files[].path must be a non-empty string" };
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(f.path)) return { error: "invalid-files", detail: "files[].path must not contain control characters" };
    paths.push(f.path);
  }
  return { paths };
}

/**
 * Snapshot every path under one aggregate budget. Any failure rejects the whole set.
 * @param {string} root
 * @param {string[]} paths  root-relative
 * @returns {{files:ReviewBlock[]}|{error:"review-file-invalid", path:string, reason:string}}
 */
function snapshotReviewFiles(root, paths) {
  /** @type {ReviewBlock[]} */ const files = [];
  let left = TOTAL_CAP;
  for (const p of paths) {
    try {
      const b = readReviewFile(root, p, left);
      files.push(b);
      left -= b.bytes;
    } catch (e) {
      return { error: "review-file-invalid", path: p, reason: e instanceof ReviewFileError ? e.reason : String(/** @type {any} */ (e)?.message || e) };
    }
  }
  return { files };
}

/**
 * Init-time setup: realpath the root, store root-relative paths, and validate by snapshotting once.
 * @param {string} cwd
 * @param {string[]} paths  as the host gave them (relative to cwd, or absolute inside it)
 * @returns {{root:string, paths:string[]}|{error:string, path?:string, reason?:string}}
 */
function initReviewFiles(cwd, paths) {
  let root;
  try { root = fs.realpathSync.native(cwd); } catch { return { error: "review-file-invalid", path: cwd, reason: "cwd not found" }; }
  // Each path is realpath'd as the OS reads it (realpath(3): `..` after a symlink and the
  // on-disk case are honoured; path.resolve would normalize lexically and could name another
  // file), and stored as its path relative to the real root. Duplicates are kept once.
  /** @type {string[]} */ const rels = [];
  for (const p of paths) {
    let real;
    try { real = fs.realpathSync.native(path.isAbsolute(p) ? p : `${cwd}${path.sep}${p}`); }
    catch (e) { return { error: "review-file-invalid", path: p, reason: `not found (${/** @type {any} */ (e).code || "error"})` }; }
    if (!inside(root, real)) return { error: "review-file-invalid", path: p, reason: "outside the review root" };
    const rel = path.relative(root, real);
    if (!rels.includes(rel)) rels.push(rel);
  }
  const snap = snapshotReviewFiles(root, rels);
  if ("error" in snap) return snap;
  return { root, paths: rels };
}

module.exports = { REVIEW_BLOCK, undeliveredSummary, MAX_REVIEW_FILES, PER_FILE_CAP, TOTAL_CAP, hooks, readReviewFile, parseFilesArg, snapshotReviewFiles, initReviewFiles };
