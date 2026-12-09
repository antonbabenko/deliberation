// @ts-nocheck -- legacy bridge; predates the strict typecheck gate (core-only). Opt-in is a separate pass.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const glob = require("../grok/glob.js");
const { readHead, isValidHeadBytes } = require("../../core/head-read.js");
const { REVIEW_BLOCK } = require("../../core/review-files.js");
const { ENTRY_ROOTS } = require("../../core/file-roots.js");

const DEFAULT_PER_FILE_CAP = Number(process.env.OPENROUTER_INLINE_MAX_BYTES) > 0
  ? Math.floor(Number(process.env.OPENROUTER_INLINE_MAX_BYTES)) : 256 * 1024;
const DEFAULT_TOTAL_CAP = Number(process.env.OPENROUTER_INLINE_MAX_TOTAL_BYTES) > 0
  ? Math.floor(Number(process.env.OPENROUTER_INLINE_MAX_TOTAL_BYTES)) : 1024 * 1024;

// Same safe directory excludes the Grok bridge uses (kept local to avoid coupling).
const DEFAULT_EXCLUDE = [
  ".git", "node_modules", "**/dist/**", "**/build/**", "**/.venv/**", "**/venv/**",
  "**/__pycache__/**", "**/target/**", "**/vendor/**", "**/*.lock",
  "**/*.tfstate*", "**/.env", "**/.env.local", "**/.ssh/**", "**/*.pem", "**/*.key",
];

function isProbablyText(buf) {
  if (!buf || buf.length === 0) return true;
  const slice = buf.subarray(0, Math.min(buf.length, 4096));
  if (slice.includes(0)) return false;
  let np = 0;
  for (const b of slice) {
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b >= 0x20 && b <= 0x7e) continue;
    if (b >= 0x80) continue;
    np++;
  }
  return np / slice.length < 0.05;
}

// `entryRoots` (optional): roots for THIS entry only, set by the unified server on absolute
// entries (core/file-roots.js), so one entry never widens what another may reach.
function resolveUnderRoots(p, roots, entryRoots) {
  const isAbs = path.isAbsolute(p);
  if (Array.isArray(entryRoots) && entryRoots.length) roots = [...roots, ...entryRoots];
  for (const root of roots) {
    const abs = isAbs ? p : path.join(root, p);
    try {
      const realRoot = fs.realpathSync(root);
      const realAbs = fs.realpathSync(abs);
      const rel = path.relative(realRoot, realAbs);
      if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return realAbs;
    } catch (_) { /* try next root */ }
  }
  return null;
}

// Turn a `files` param into { blocks: string[], notes: string[], fileDelivery: object[] }.
// blocks are "=== <name> ===\n<content>" text segments; fileDelivery has one row per unit
// ({ id, path, channel, delivered, reason? }); notes are the undelivered rows as text.
// An entry with `text` (a consensus-step review block) is sent from memory: its path is a
// label and is never read.
function inlineFiles(files, opts = {}) {
  const roots = (opts.roots && opts.roots.length) ? opts.roots : [process.cwd()];
  const perFileCap = opts.perFileCap != null ? opts.perFileCap : DEFAULT_PER_FILE_CAP;
  const totalCap = opts.totalCap != null ? opts.totalCap : DEFAULT_TOTAL_CAP;
  const blocks = [];
  const fileDelivery = [];
  let total = 0;

  function row(entry, p, delivered, reason) {
    fileDelivery.push({ id: entry.id || p, path: p, channel: entry.channel || "caller", delivered, ...(reason ? { reason } : {}) });
  }

  // `preread`: a review block the server already checked (UTF-8, no NUL); the byte-ratio sniff
  // would reject legitimate text such as ANSI-escaped logs, and Grok sends it unchanged.
  function addBuf(entry, p, label, buf, preread) {
    if (!preread && !isProbablyText(buf)) { row(entry, p, false, "skipped (binary)"); return; }
    if (total + buf.length > totalCap) { row(entry, p, false, `omitted (aggregate inline budget ${totalCap} bytes exceeded)`); return; }
    total += buf.length;
    blocks.push(`=== ${label} ===\n${buf.toString("utf8")}`);
    row(entry, p, true);
  }

  function addFile(entry, abs, p, label, headBytes) {
    let buf;
    if (headBytes !== undefined) {
      // Head read: truncates instead of skipping, and content plus marker stays within perFileCap.
      try { ({ buf } = readHead(abs, headBytes, perFileCap)); } catch (e) { row(entry, p, false, `skipped (read error: ${e.message})`); return; }
    } else {
      let st;
      try { st = fs.statSync(abs); } catch (e) { row(entry, p, false, `skipped (stat error: ${e.message})`); return; }
      // A FIFO or device would block the synchronous read below.
      if (!st.isFile()) { row(entry, p, false, "skipped (not a regular file)"); return; }
      if (st.size > perFileCap) { row(entry, p, false, `skipped (${st.size} bytes > per-file cap ${perFileCap})`); return; }
      try { buf = fs.readFileSync(abs); } catch (e) { row(entry, p, false, `skipped (read error: ${e.message})`); return; }
    }
    addBuf(entry, p, label, buf);
  }

  for (const entry of files || []) {
    if (entry.file_id !== undefined || entry.file_url !== undefined) {
      throw new Error("file_id / file_url are not supported by the OpenRouter bridge (text-inline only)");
    }
    if (entry.headBytes !== undefined) {
      if (!entry.path) throw new Error("headBytes applies only to path entries");
      if (!isValidHeadBytes(entry.headBytes)) throw new Error("headBytes must be a positive integer");
      if (entry.mode === "upload") throw new Error('headBytes cannot be combined with mode "upload"');
    }
    // Pre-read text only from a server-made review block; a caller's `text` is ignored.
    if (entry.path && typeof entry.text === "string" && entry[REVIEW_BLOCK] === true) {
      const buf = Buffer.from(entry.text, "utf8");
      if (buf.length > perFileCap) { row(entry, entry.path, false, `skipped (${buf.length} bytes > per-file cap ${perFileCap})`); continue; }
      addBuf(entry, entry.path, entry.path, buf, true);
    } else if (entry.path) {
      const abs = resolveUnderRoots(entry.path, roots, entry[ENTRY_ROOTS]);
      if (!abs) { row(entry, entry.path, false, "skipped (not found under roots)"); continue; }
      addFile(entry, abs, entry.path, path.basename(entry.path), entry.headBytes);
    } else if (entry.dir) {
      const absDir = resolveUnderRoots(entry.dir, roots, entry[ENTRY_ROOTS]);
      if (!absDir) { row(entry, entry.dir, false, "skipped (dir not found under roots)"); continue; }
      const exclude = entry.excludeReset === true ? (entry.exclude || []) : [...DEFAULT_EXCLUDE, ...(entry.exclude || [])];
      let walked;
      try {
        ({ files: walked } = glob.walk(absDir, {
          include: entry.include || ["**/*"],
          exclude,
          maxFiles: entry.maxFiles || 50,
          maxBytes: entry.maxBytes || 128 * 1024 * 1024,
        }));
      } catch (e) {
        row(entry, entry.dir, false, `skipped (${e.message})`);
        continue;
      }
      if (!walked.length) { row(entry, entry.dir, false, "skipped (dir matched no files)"); continue; }
      for (const w of walked) {
        const rel = path.relative(absDir, w.abs) || path.basename(w.abs);
        const p = path.join(entry.dir, rel);
        addFile({ ...entry, id: p }, w.abs, p, rel);
      }
    }
  }
  const notes = fileDelivery.filter((r) => !r.delivered).map((r) => `${path.basename(r.path)}: ${r.reason}`);
  return { blocks, notes, fileDelivery };
}

module.exports = { inlineFiles, DEFAULT_PER_FILE_CAP, DEFAULT_TOTAL_CAP };
