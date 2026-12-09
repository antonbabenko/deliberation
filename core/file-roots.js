"use strict";

/**
 * core/file-roots.js - which files an inline (file-blind) provider may read for the caller's
 * attachments.
 *
 * The host chooses `cwd` and every `files[]` entry, so `cwd` is not a boundary against the
 * host: a host that may set `cwd` anywhere may also name any absolute path. Containing an
 * absolute path to `cwd` only dropped files the host asked for, and only on the voices that
 * inline files (Codex and Gemini read the same path from disk), so one fan-out answered from
 * different evidence.
 *
 * So each absolute entry gets roots of its own, attached under `ENTRY_ROOTS` and used by the
 * bridge for that entry only, on top of the shared `[cwd]`. A `path` entry is its own root
 * when it is a regular file whose real target stays in its own folder; a symlink pointing
 * elsewhere gets no root and is refused unless it lands under `cwd`. A `dir` entry is the
 * root of its own walk. One entry can never widen what another reaches, and relative entries
 * get nothing extra, so they resolve only under `cwd`.
 */

const fs = require("node:fs");
const path = require("node:path");

/** Per-entry roots. A symbol, so a host cannot set it through JSON tool arguments. */
const ENTRY_ROOTS = Symbol.for("deliberation.entryRoots");

/**
 * The real path of `p` (absolute) when it is a regular file inside its own folder, symlinks
 * followed; otherwise null. Returning the real path binds the root to the target that passed
 * this check: if the link is repointed before the bridge reads it, the new target no longer
 * matches the root and is refused.
 * @param {string} p
 * @returns {string|null}
 */
function ownFileRoot(p) {
  try {
    const real = fs.realpathSync(p);
    if (!fs.statSync(real).isFile()) return null;
    const rel = path.relative(fs.realpathSync(path.dirname(p)), real);
    // "..notes.md" is inside; only ".." itself or "../..." leaves the folder.
    const inside = rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
    return inside ? real : null;
  } catch { return null; }
}

/**
 * Copies of the caller's files, with per-entry roots on absolute entries.
 * @param {import("./types.js").FileRef[]|undefined} files
 * @returns {import("./types.js").FileRef[]}
 */
function scopeFiles(files) {
  return (files || []).map((f) => {
    const e = /** @type {{path?:unknown, dir?:unknown}} */ (f);
    // `path` wins over `dir` with the bridges' own truthy test, so the two never disagree on
    // which key an entry uses, and a relative path never inherits a dir's root.
    if (typeof e.path === "string" && e.path) {
      if (!path.isAbsolute(e.path)) return f;
      const real = ownFileRoot(e.path);
      return { ...f, [ENTRY_ROOTS]: real ? [real] : [] };
    }
    if (typeof e.dir === "string" && e.dir && path.isAbsolute(e.dir)) return { ...f, [ENTRY_ROOTS]: [e.dir] };
    return f;
  });
}

module.exports = { ENTRY_ROOTS, scopeFiles };
