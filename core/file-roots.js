"use strict";

/**
 * core/file-roots.js - the directories an inline (file-blind) provider may read the
 * caller's attachments from.
 *
 * The host chooses `cwd` and every `files[]` entry, so `cwd` is not a boundary against the
 * host: a host that may set `cwd` anywhere may also name any absolute path. Containing an
 * absolute path to `cwd` only dropped files the host asked for, and only on the voices that
 * inline files (Codex and Gemini read the same path from disk), so one fan-out answered from
 * different evidence. Each absolute entry therefore adds its own directory as a root.
 * Callers pass `relativeRoots: [cwd]` beside these roots, so a relative entry still resolves
 * only under `cwd` and never under a folder added for an absolute entry; symlink escapes are
 * still refused by the bridge's realpath check.
 */

const path = require("node:path");

/**
 * @param {{cwd?:string, files?:import("./types.js").FileRef[]}} req
 * @returns {string[]}  `cwd` (or process.cwd()) first, then one directory per absolute entry
 */
function fileRoots(req) {
  const roots = [req.cwd || process.cwd()];
  for (const f of req.files || []) {
    const e = /** @type {{path?:unknown, dir?:unknown}} */ (f);
    if (typeof e.path === "string" && path.isAbsolute(e.path)) roots.push(path.dirname(e.path));
    else if (typeof e.dir === "string" && path.isAbsolute(e.dir)) roots.push(e.dir);
  }
  return [...new Set(roots)];
}

module.exports = { fileRoots };
