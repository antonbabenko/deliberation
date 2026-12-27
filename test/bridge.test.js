"use strict";
const { test } = require("node:test");
// The drain tests assert the bridge's post-timeout recovery, which is deliberately OFF under a
// host tool-call cap (core/host-budget.js graceWithinHostBudget). A capped host running this
// suite (Claude Code on the web exports MCP_TOOL_TIMEOUT=60000) must not change what it asserts.
delete process.env.MCP_TOOL_TIMEOUT;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startBridge, send, collectResponses, readArgv } = require("./_helpers.js");

// --- argv mapping ---

test("A1: default call -> argv has --sandbox, -p, --print-timeout; not -m/-o", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  await responsesP;

  const argv = readArgv(child.argvLog)[0];
  assert.ok(argv, "captured an agy invocation");
  assert.ok(argv.includes("--sandbox"), "read-only default maps to --sandbox");
  assert.ok(argv.includes("-p"), "argv contains -p");
  assert.ok(argv.includes("--print-timeout"), "argv contains --print-timeout");
  assert.ok(!argv.includes("-m"), "argv does NOT contain -m");
  assert.ok(!argv.includes("-o"), "argv does NOT contain -o");
  assert.ok(!argv.includes("--dangerously-skip-permissions"), "no skip-perms on read-only");
});

test("A2: workspace-write -> --dangerously-skip-permissions (no --sandbox)", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", sandbox: "workspace-write" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  await responsesP;

  const argv = readArgv(child.argvLog)[0];
  assert.ok(argv.includes("--dangerously-skip-permissions"), "workspace-write maps to --dangerously-skip-permissions");
  assert.ok(!argv.includes("--sandbox"), "workspace-write does NOT add --sandbox");
});

test("A3: include-directories -> repeated --add-dir", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", "include-directories": ["/a", "/b"] } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  await responsesP;

  const argv = readArgv(child.argvLog)[0];
  const addDirCount = argv.filter((a) => a === "--add-dir").length;
  assert.equal(addDirCount, 2, "two --add-dir flags");
  assert.ok(argv.includes("/a"), "first dir present");
  assert.ok(argv.includes("/b"), "second dir present");
  assert.ok(!argv.includes("--include-directories"), "no legacy --include-directories flag");
});

test("A5: gemini-reply -> --conversation <threadId>", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini-reply", arguments: { threadId: "abc", prompt: "follow up" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  await responsesP;

  const argv = readArgv(child.argvLog)[0];
  const idx = argv.indexOf("--conversation");
  assert.notEqual(idx, -1, "argv contains --conversation");
  assert.equal(argv[idx + 1], "abc", "conversation id follows the flag");
});

test("A6: agy stdin is closed so print mode is not stalled waiting for EOF", async () => {
  // fake-agy-needs-stdin-eof.sh blocks on `cat` until stdin EOF, then prints.
  // The bridge must spawn agy with stdin /dev/null (not an open pipe) or this stalls.
  const child = startBridge({ fakeBin: "fake-agy-needs-stdin-eof.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", timeout: 8000 } },
  });
  setTimeout(() => child.stdin.end(), 3000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.ok(r, "got tools/call response (no stdin-EOF stall)");
  assert.ok(!r.result.isError, "not an error: " + JSON.stringify(r.result));
  assert.equal(r.result.content[0].text, "STDIN EOF OK");
});

// --- output handling ---

test("O1: plain stdout -> content text + conversation-id threadId", async () => {
  const convFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cdg-conv-")), "last_conversations.json");
  const child = startBridge({
    fakeBin: "fake-agy.sh",
    env: { AGY_LAST_CONVERSATIONS: convFile },
  });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi" } },
  });
  setTimeout(() => child.stdin.end(), 1500);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.ok(!r.result.isError, "not an error: " + JSON.stringify(r.result));
  assert.equal(r.result.content[0].text, "FAKE AGY OK");
  assert.equal(r.result.threadId, "11111111-2222-3333-4444-555555555555");
});

test("O2: stdout Error: sentinel (exit 0) -> isError, errorKind timeout", async () => {
  const child = startBridge({ fakeBin: "fake-agy-error.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "deep" } },
  });
  setTimeout(() => child.stdin.end(), 1500);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.result.isError, true, "isError");
  assert.equal(r.result.errorKind, "timeout", "stdout 'Error: timed out' -> timeout");
});

test("O3: stderr failure -> isError, stderr wins over stdout banner", async () => {
  const child = startBridge({ fakeBin: "fake-agy-stderr-fail.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi" } },
  });
  setTimeout(() => child.stdin.end(), 1500);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.result.isError, true, "isError");
  // classifier no longer special-cases trust text -> unknown kind.
  assert.equal(r.result.errorKind, "unknown", "classified from stderr text");
  const text = r.result.content[0].text;
  assert.ok(text.includes("trust check failed"), "stderr text surfaced");
  assert.ok(!text.includes("agy config banner"), "stdout banner not surfaced");
});

// --- timeout-recovery (stdout drain) ---

test("R-A: drain completes -> recovered:true with final answer", async () => {
  const child = startBridge({
    fakeBin: "fake-agy-timeout-recover.sh",
    env: { FAKE_AGY_SLEEP: "3" },
  });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "deep", timeout: 800, "recovery-grace": 6000 } },
  });
  setTimeout(() => child.stdin.end(), 9000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.ok(!r.result.isError, "not an error: " + JSON.stringify(r.result));
  assert.equal(r.result.recovered, true, "recovered flag");
  assert.equal(r.result.content[0].text, "RECOVERED ANSWER OK");
});

test("R-B: drain exceeds grace -> timeout, no recovered flag", async () => {
  const child = startBridge({
    fakeBin: "fake-agy-timeout-recover.sh",
    env: { FAKE_AGY_SLEEP: "20" },
  });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "deep", timeout: 500, "recovery-grace": 1500 } },
  });
  setTimeout(() => child.stdin.end(), 6000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.result.isError, true, "isError");
  assert.equal(r.result.errorKind, "timeout", "errorKind timeout");
  assert.ok(!JSON.stringify(r.result).includes("recovered"), "no recovered field in JSON");
});

test("B8b: GEMINI_DISABLE_TIMEOUT_RECOVERY=1 keeps legacy timeout", async () => {
  const child = startBridge({
    fakeBin: "fake-agy-timeout-recover.sh",
    env: { FAKE_AGY_SLEEP: "20", GEMINI_DISABLE_TIMEOUT_RECOVERY: "1" },
  });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "deep", timeout: 500, "recovery-grace": 10000 } },
  });
  setTimeout(() => child.stdin.end(), 5000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.result.isError, true);
  assert.equal(r.result.errorKind, "timeout");
  assert.equal(r.result.retryable, true);
});

// Resolve as soon as the response for `id` arrives, so timing assertions measure
// response latency rather than the long-running stdin server's close time.
function awaitResponse(child, id) {
  return new Promise((resolve) => {
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try { const o = JSON.parse(line); if (o.id === id) resolve(o); } catch (_) {}
      }
    });
    child.on("close", () => resolve(null));
  });
}

test("R-C: grace=0 hard timeout kills agy via SIGTERM/SIGKILL (no wait-for-exit)", async () => {
  const child = startBridge({ fakeBin: "fake-agy-slow.sh" });
  const got2 = awaitResponse(child, 2);
  const t0 = Date.now();
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "slow", timeout: 500, "recovery-grace": 0 } },
  });
  const r = await got2;
  const elapsed = Date.now() - t0;
  child.stdin.end();
  child.kill();

  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true, "isError");
  assert.equal(r.result.errorKind, "timeout", "errorKind timeout");
  assert.equal(r.result.retryable, true, "retryable");
  // fake-agy-slow.sh sleeps 30s; the legacy kill path must return far sooner,
  // proving SIGTERM/SIGKILL fired rather than waiting for the child to exit.
  assert.ok(elapsed < 5000, "returned before the fixture's 30s sleep, got " + elapsed + "ms");
});

test("R-D: drain-window failure (stdout Error: during drain) -> timeout, not recovered", async () => {
  const child = startBridge({
    fakeBin: "fake-agy-slow-error.sh",
    env: { FAKE_AGY_SLEEP: "3" },
  });
  const got2 = awaitResponse(child, 2);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "deep", timeout: 500, "recovery-grace": 6000 } },
  });
  const r = await got2;
  child.stdin.end();
  child.kill();
  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true, "isError");
  assert.equal(r.result.errorKind, "timeout", "drain-window failure classified as timeout");
  const blob = JSON.stringify(r.result);
  assert.ok(!blob.includes("recovered"), "no recovered field in JSON");
  assert.ok(!blob.includes("partial answer so far"), "partial text not returned as a successful answer");
});

// --- reply guards ---

test("G1: gemini-reply threadId 'unknown' -> -32602", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini-reply", arguments: { threadId: "unknown", prompt: "x" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.error && r.error.code, -32602);
});

test("G2: gemini-reply threadId 'latest' -> -32602", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini-reply", arguments: { threadId: "latest", prompt: "x" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.error && r.error.code, -32602);
});

test("G3: gemini-reply threadId '' -> -32602", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini-reply", arguments: { threadId: "   ", prompt: "x" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.error && r.error.code, -32602);
});

// --- model param is pinned onto argv via agy's --model ---

test("M1: model param reaches argv as --model, before the -p tail", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", model: "gemini-3.1-pro-low" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.ok(!r.error, "model accepted");
  const argv = readArgv(child.argvLog)[0];
  const i = argv.indexOf("--model");
  assert.ok(i >= 0, "--model flag present");
  assert.equal(argv[i + 1], "gemini-3.1-pro-low", "caller's model wins");
  assert.ok(i < argv.lastIndexOf("-p"), "--model precedes the -p prompt tail");
});

test("M1b: absent model falls back to the pinned default, not settings.json", async () => {
  // Blank GEMINI_DEFAULT_MODEL in the CHILD env: DEFAULT_MODEL reads that var at
  // module load, so without this the assertion below pins whatever the developer
  // or CI runner happens to export rather than the built-in constant. "" is falsy,
  // which is how the env is neutralized (a merged env cannot delete a key).
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { GEMINI_DEFAULT_MODEL: "" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  assert.ok(!responses.find((x) => x.id === 2).error, "call ok");
  const argv = readArgv(child.argvLog)[0];
  const i = argv.indexOf("--model");
  assert.ok(i >= 0, "--model always pinned");
  assert.equal(argv[i + 1], "auto-gemini-3", "portable built-in default applied");
});

test("M1c: an agy without --model support gets no --model in argv (call still succeeds)", async () => {
  // agy < 1.0.9 rejects unknown flags outright, so passing --model there would fail
  // EVERY call. The capability probe must degrade to the pre-pin behavior instead.
  // The fixture errors out if it ever sees --model, so a regression fails loudly.
  const child = startBridge({ fakeBin: "fake-agy-nomodel.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", model: "gemini-3.1-pro-low" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  assert.ok(!responses.find((x) => x.id === 2).error, "call succeeds on an old agy");
  const argv = readArgv(child.argvLog)[0];
  assert.ok(!argv.includes("--model"), "no --model flag for an agy that cannot parse it");
  assert.ok(argv.lastIndexOf("-p") >= 0, "prompt tail still intact");
});

test("M1d: an agy that prints --help to stderr is still detected as supporting --model (#180)", async () => {
  // agy 1.1.x writes its usage to stderr only (stdout is empty). A probe that reads
  // stdout alone never sees --model, warns "does not support --model" on every boot, and
  // silently drops the operator's model pin - issue #180, finding 1.
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { FAKE_AGY_HELP_STREAM: "stderr" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", model: "gemini-3.1-pro-low" } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  assert.ok(!responses.find((x) => x.id === 2).error, "call ok");
  const argv = readArgv(child.argvLog)[0];
  const i = argv.indexOf("--model");
  assert.ok(i >= 0, "--model detected from stderr usage text");
  assert.equal(argv[i + 1], "gemini-3.1-pro-low", "pin not dropped");
});

test("M1e: a --model pin agy rejects is retried without the pin, then omitted for the rest of the process", async () => {
  // The probe fix in M1d means the pin is now actually sent. The built-in default
  // (`auto-gemini-3`) is not in `agy models` on agy 1.1.x, and agy exits 1 with
  // "invalid model selection" - which would turn a silently-ignored pin into every
  // call failing. The bridge must self-heal: retry without the pin, warn, and stop
  // sending that id for the rest of the process (agy takes ~3.5s to reject it).
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { FAKE_AGY_REJECT_MODEL: "1" } });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi", model: "auto-gemini-3" } } });
  setTimeout(() => {
    send(child, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gemini", arguments: { prompt: "again", model: "auto-gemini-3" } } });
  }, 800);
  setTimeout(() => child.stdin.end(), 1800);
  const responses = await responsesP;
  const r2 = responses.find((x) => x.id === 2);
  const r3 = responses.find((x) => x.id === 3);
  assert.ok(r2 && !r2.result.isError, "first call succeeds after the fallback: " + JSON.stringify(r2 && r2.result));
  assert.equal(r2.result.content[0].text, "FAKE AGY OK");
  assert.equal(r2.result.pinDropped, true, "the response says the run did not use the pinned model");
  assert.ok(r3 && !r3.result.isError, "second call succeeds: " + JSON.stringify(r3 && r3.result));
  assert.equal(r3.result.pinDropped, true, "omitted up front still reports the dropped pin");
  // readArgv splits on "\n" and the advisory guard puts newlines inside the -p prompt
  // element, so one agy run parses as several chunks; the flags live in the first chunk,
  // which is the only one carrying --sandbox.
  const invocations = readArgv(child.argvLog).filter((a) => a.includes("--sandbox"));
  assert.equal(invocations.length, 3, "attempt with pin, retry without, then one direct call");
  assert.ok(invocations[0].includes("--model"), "first attempt carried the pin");
  assert.ok(!invocations[1].includes("--model"), "retry dropped the pin");
  assert.ok(!invocations[2].includes("--model"), "rejected id is omitted up front next time");
  assert.match(stderr, /rejected --model "auto-gemini-3"/);
  assert.equal((stderr.match(/rejected --model/g) || []).length, 1, "warned once per model");
});

test("M1f: an explicit pin agy rejects fails loudly as model-not-allowed - no silent model swap", async () => {
  // Review round 1 (#180): only the SHIPPED alias may fall back. An id the operator typed
  // (config.json, GEMINI_DEFAULT_MODEL, or the call) that agy does not know is a config
  // error; running some other model behind their back would be worse than failing.
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { FAKE_AGY_REJECT_MODEL: "1" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi", model: "gemini-3.1-pro-lo" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true, "typo'd pin must not run on another model: " + JSON.stringify(r.result));
  assert.equal(r.result.errorKind, "model-not-allowed");
  assert.equal(r.result.retryable, false, "deterministic config error is never retried");
  assert.match(r.result.content[0].text, /invalid model selection/, "agy's own message (with its catalog) is forwarded");
  const runs = readArgv(child.argvLog).filter((a) => a.includes("--sandbox"));
  assert.equal(runs.length, 1, "no retry without the pin");
  assert.ok(runs[0].includes("--model"), "the operator's pin was sent as asked");
});

test("M1g: agy auto-denying a read in print mode fails as permission with a read-only hint, not retried", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { FAKE_AGY_DENY_READ: "1" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true);
  assert.equal(r.result.errorKind, "permission");
  assert.equal(r.result.retryable, false);
  assert.match(r.result.content[0].text, /auto-denied/, "agy's own message is forwarded");
  assert.match(r.result.content[0].text, /^Error: \[deliberation\][^]*never use --dangerously-skip-permissions/, "hint leads the message and steers away from skip-permissions");
});

test("M1: model empty string -> -32602", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", model: "   " } },
  });
  setTimeout(() => child.stdin.end(), 1000);
  const responses = await responsesP;
  const r = responses.find((x) => x.id === 2);
  assert.equal(r.error && r.error.code, -32602);
});

// --- pure classifier units (no spawn) ---

test("C2: classifyGeminiError preserves timeout / parse / missing-cli / abort", () => {
  const { classifyGeminiError } = require("../server/gemini/index.js");
  assert.deepEqual(classifyGeminiError("anything", "timeout"), { errorKind: "timeout", retryable: true });
  assert.deepEqual(classifyGeminiError("anything", "parse"),   { errorKind: "parse",   retryable: false });
  const missing = classifyGeminiError("Antigravity CLI (agy) not found", null);
  assert.equal(missing.errorKind, "missing-cli");
  assert.equal(missing.retryable, false);
  const abort = classifyGeminiError("AbortError: signal aborted", null);
  assert.equal(abort.errorKind, "upstream-abort");
  assert.equal(abort.retryable, true);
  // The Windows shim rejection (issue #170) carries code "missing-cli" rather than matching
  // the "(agy) not found" phrase, because a found-but-unspawnable shim is not a missing install.
  const shim = classifyGeminiError("agy resolved only to a shell shim (C:\\npm\\agy.cmd)", "missing-cli");
  assert.equal(shim.errorKind, "missing-cli");
  assert.equal(shim.retryable, false);
});

test("C2b: classifyGeminiError maps only the stderr-backed permission code, never message text", () => {
  const { classifyGeminiError } = require("../server/gemini/index.js");
  // Verbatim agy 1.5 print-mode text: a read outside the workspace (e.g. through a symlink)
  // needs a confirmation that headless mode cannot show, so agy denies it and prints nothing.
  const msg = 'jetski: no output produced \u2014 a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.';
  assert.deepEqual(classifyGeminiError(msg, "permission"), { errorKind: "permission", retryable: false });
  // runGeminiOnce sets the code only from agy's stderr; the same text without it (stdout
  // sentinel, abort, other paths) is not a permission denial.
  assert.equal(classifyGeminiError(msg, undefined).errorKind, "unknown");
  assert.equal(classifyGeminiError("AbortError: aborted; " + msg, undefined).errorKind, "upstream-abort");
  assert.deepEqual(classifyGeminiError(msg, "timeout"), { errorKind: "timeout", retryable: true });
});

test("C2c: the permission hint survives the core adapter's message cap", () => {
  const { classifyGeminiError, PERMISSION_HINT } = require("../server/gemini/index.js");
  const { toErrorResult } = require("../core/provider.js");
  // A long agy stderr after the hint must not push the read-only warning past the cap.
  const err = { code: "permission", message: PERMISSION_HINT + "x".repeat(2000) };
  const r = /** @type {any} */ (toErrorResult("gemini", "m", Date.now(), err, (_s, code) => classifyGeminiError(err.message, code)));
  assert.equal(r.errorKind, "permission");
  assert.equal(r.retryable, false);
  assert.match(r.message, /never use --dangerously-skip-permissions/);
});

test("C3: classifyGeminiError falls back to unknown for unrelated text", () => {
  const { classifyGeminiError } = require("../server/gemini/index.js");
  const r = classifyGeminiError("network blip", null);
  assert.equal(r.errorKind, "unknown");
  assert.equal(r.retryable, false);
  assert.equal(r.hint, undefined);
  assert.equal(classifyGeminiError(null, null).errorKind, "unknown");
  assert.equal(classifyGeminiError(undefined, null).errorKind, "unknown");
});

// --- resolveConversationId unit (exported) ---

test("C4: resolveConversationId reads cwd->id map, returns null on miss", () => {
  const { resolveConversationId } = require("../server/gemini/index.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdg-rc-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cdg-rc-cwd-"));
  const mapFile = path.join(dir, "last_conversations.json");
  const real = fs.realpathSync(cwd);
  fs.writeFileSync(mapFile, JSON.stringify({ [real]: "id-xyz" }));
  const prev = process.env.AGY_LAST_CONVERSATIONS;
  process.env.AGY_LAST_CONVERSATIONS = mapFile;
  try {
    assert.equal(resolveConversationId(cwd), "id-xyz");
    assert.equal(resolveConversationId("/no/such/dir/anywhere"), null);
  } finally {
    if (prev === undefined) delete process.env.AGY_LAST_CONVERSATIONS;
    else process.env.AGY_LAST_CONVERSATIONS = prev;
  }
});

// --- advisory read-only enforcement (pure units; no spawn) ---

test("S1: buildAgyArgs guards the question on advisory runs, not on workspace-write", () => {
  const { buildAgyArgs, READ_ONLY_GUARD } = require("../server/gemini/index.js");
  const ro = buildAgyArgs({ prompt: "hi" });
  const roPrompt = ro[ro.lastIndexOf("-p") + 1];
  assert.ok(roPrompt.endsWith(`${READ_ONLY_GUARD}\n\nhi`), "read-only prompt guards the question");

  const ww = buildAgyArgs({ prompt: "hi", sandbox: "workspace-write" });
  const wwPrompt = ww[ww.lastIndexOf("-p") + 1];
  assert.ok(!wwPrompt.includes(READ_ONLY_GUARD), "workspace-write prompt is unguarded");
  assert.ok(wwPrompt.endsWith("\n\nhi"), "the question stays last");
  assert.ok(ww.includes("--dangerously-skip-permissions"), "workspace-write maps to skip-perms");
});

test("S2: order is instructions, date grounding, then the guard directly on the question", () => {
  const { buildAgyArgs, READ_ONLY_GUARD } = require("../server/gemini/index.js");
  const a = buildAgyArgs({ prompt: "Q", developerInstructions: "SYS" });
  const prompt = a[a.lastIndexOf("-p") + 1];
  assert.match(prompt, /^SYS\n\nCurrent date \(UTC\): \d{4}-\d{2}-\d{2}\. /, "dev instructions lead, then the date note");
  assert.ok(prompt.endsWith(`\n\n${READ_ONLY_GUARD}\n\nQ`), "the guard sits directly on the question");
});

test("S3: advisoryEnv drops the kill-switch and scrubs push/exfil + credential-shaped env", () => {
  const { advisoryEnv } = require("../server/gemini/index.js");
  const out = advisoryEnv({
    DELIBERATION_DISABLE_OS_SANDBOX: "1",
    GITHUB_TOKEN: "ght", GH_TOKEN: "gh", GIT_ASKPASS: "x", SSH_AUTH_SOCK: "/sock",
    // Credential-shaped vars an advisory delegate has no need for. agy's own
    // Gemini auth lives in ~/.gemini (OAuth), NOT in GEMINI_API_KEY, so the
    // credential-name scrub correctly drops API_KEY-shaped vars too.
    GEMINI_API_KEY: "drop", PATH: "/usr/bin", HOME: "/Users/x", LANG: "en_US.UTF-8",
    XDG_DATA_HOME: "/Users/x/.local/share",
  });
  assert.equal("DELIBERATION_DISABLE_OS_SANDBOX" in out, false);
  for (const k of ["GITHUB_TOKEN", "GH_TOKEN", "GIT_ASKPASS", "SSH_AUTH_SOCK", "GEMINI_API_KEY"]) {
    assert.equal(k in out, false, `${k} scrubbed`);
  }
  assert.equal(out.PATH, "/usr/bin", "PATH preserved");
  assert.equal(out.HOME, "/Users/x", "HOME preserved");
  assert.equal(out.LANG, "en_US.UTF-8", "locale preserved");
  assert.equal(out.XDG_DATA_HOME, "/Users/x/.local/share", "XDG preserved without sandboxCacheRoot");
  assert.equal("npm_config_cache" in out, false, "no sandbox redirect without sandboxCacheRoot");
});

test("S3b: advisoryEnv redirects npm cache and XDG dirs into sandboxCacheRoot when Seatbelt is active", () => {
  const { advisoryEnv } = require("../server/gemini/index.js");
  const root = "/private/var/folders/zz/deliberation-agy-sandbox-abc";
  for (const baseEnv of [
    { PATH: "/usr/bin", NPM_CONFIG_CACHE: "/Users/x/.npm", NPM_CONFIG_UPDATE_NOTIFIER: "true", XDG_DATA_HOME: "/Users/x/.local/share" },
    { PATH: "/usr/bin", npm_config_cache: "/Users/x/.npm", npm_config_update_notifier: "true", XDG_CACHE_HOME: "/Users/x/.cache" },
  ]) {
    const out = advisoryEnv(baseEnv, { sandboxCacheRoot: root });
    assert.equal("NPM_CONFIG_CACHE" in out, false, "uppercase NPM_CONFIG_CACHE cleared");
    assert.equal("NPM_CONFIG_UPDATE_NOTIFIER" in out, false, "uppercase notifier override cleared");
    assert.equal(out.npm_config_cache, path.join(root, "npm"));
    assert.equal(out.npm_config_update_notifier, "false");
    assert.equal(out.XDG_DATA_HOME, path.join(root, "xdg-data"));
    assert.equal(out.XDG_CACHE_HOME, path.join(root, "xdg-cache"));
    assert.equal(out.XDG_STATE_HOME, path.join(root, "xdg-state"));
  }
});

test("S3c: createSandboxCacheRoot allocates fresh mode-0700 per-run dirs and throws on unusable tmpdir", () => {
  const { createSandboxCacheRoot } = require("../server/gemini/index.js");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cdg-sbx-cache-"));
  try {
    const first = createSandboxCacheRoot(tmp);
    const second = createSandboxCacheRoot(tmp);
    assert.notEqual(first, second, "each launch gets its own isolated cache root");
    for (const root of [first, second]) {
      if (process.platform !== "win32") {
        assert.equal(fs.lstatSync(root).mode & 0o777, 0o700, "cache root is mode 0700");
      }
      for (const sub of ["npm", "xdg-data", "xdg-cache", "xdg-state"]) {
        const subPath = path.join(root, sub);
        assert.ok(fs.lstatSync(subPath).isDirectory(), `${sub} created`);
        if (process.platform !== "win32") {
          assert.equal(fs.lstatSync(subPath).mode & 0o777, 0o700, `${sub} is mode 0700`);
        }
      }
    }

    const notADir = path.join(tmp, "file-not-dir");
    fs.writeFileSync(notADir, "x");
    assert.throws(
      () => createSandboxCacheRoot(notADir),
      /Failed to prepare sandbox temp cache/,
      "unusable tmpdir throws a clear error instead of silently returning null"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("S4: buildSpawnCommand wraps in sandbox-exec on darwin read-only with sandbox-exec present", () => {
  const { buildSpawnCommand } = require("../server/gemini/index.js");
  const r = buildSpawnCommand({
    bin: "agy", args: ["--sandbox", "-p", "hi"], readOnly: true,
    platform: "darwin", home: "/Users/x", tmpdir: "/private/var/folders/zz",
    sandboxExecPath: "/usr/bin/sandbox-exec",
  });
  assert.equal(r.osSandbox, true);
  assert.equal(r.cmd, "/usr/bin/sandbox-exec");
  assert.equal(r.argv[0], "-p");
  assert.ok(/\(deny file-write\*\)/.test(r.argv[1]), "profile denies file writes");
  assert.ok(r.argv[1].includes('(subpath "/Users/x/.gemini")'), "profile allows ~/.gemini writes");
  assert.ok(r.argv[1].includes('(subpath "/private/var/folders/zz")'), "profile allows tmpdir writes");
  assert.deepEqual(r.argv.slice(2), ["agy", "--sandbox", "-p", "hi"], "agy argv preserved as tail");
});

test("S5: buildSpawnCommand stays unwrapped when not eligible (not read-only / linux / disabled / no sandbox-exec)", () => {
  const { buildSpawnCommand } = require("../server/gemini/index.js");
  const base = { bin: "agy", args: ["-p", "hi"], home: "/Users/x", tmpdir: "/tmp", platform: "darwin", sandboxExecPath: "/usr/bin/sandbox-exec" };
  assert.equal(buildSpawnCommand({ ...base, readOnly: false }).osSandbox, false);
  assert.equal(buildSpawnCommand({ ...base, readOnly: true, platform: "linux" }).osSandbox, false);
  assert.equal(buildSpawnCommand({ ...base, readOnly: true, disabled: true }).osSandbox, false);
  assert.equal(buildSpawnCommand({ ...base, readOnly: true, sandboxExecPath: null }).osSandbox, false);
  const u = buildSpawnCommand({ ...base, readOnly: false });
  assert.equal(u.cmd, "agy");
  assert.deepEqual(u.argv, ["-p", "hi"]);
});

test("S5b: on win32 the plan is unwrapped and carries an interposed interpreter through intact", () => {
  // Seatbelt is darwin-only, so Windows must stay unwrapped - and it is the caller that
  // resolves the shim (issue #170), so whatever cmd/args it hands in must survive verbatim,
  // interpreter first. A reorder here would spawn node with agy's flags.
  const { buildSpawnCommand } = require("../server/gemini/index.js");
  const r = buildSpawnCommand({
    bin: "C:\\Program Files\\nodejs\\node.exe",
    args: ["C:\\npm\\node_modules\\agy\\bin\\agy.js", "-p", "hi"],
    readOnly: true,
    platform: "win32",
    home: "C:\\Users\\x",
    tmpdir: "C:\\Temp",
    sandboxExecPath: "/usr/bin/sandbox-exec",
  });
  assert.equal(r.osSandbox, false);
  assert.equal(r.cmd, "C:\\Program Files\\nodejs\\node.exe");
  assert.deepEqual(r.argv, ["C:\\npm\\node_modules\\agy\\bin\\agy.js", "-p", "hi"]);
});

test("S6: a home path with a quote is escaped into the seatbelt literal", () => {
  const { buildSeatbeltProfile } = require("../server/gemini/index.js");
  const prof = buildSeatbeltProfile({ home: '/Users/a"b', tmpdir: "/tmp" });
  assert.ok(prof.includes('(subpath "/Users/a\\"b/.gemini")'), "quote in path is backslash-escaped");
});

test("S7: diffGitState flags HEAD or status changes, ignores null snapshots", () => {
  const { diffGitState } = require("../server/gemini/index.js");
  assert.equal(diffGitState({ head: "a", status: "" }, { head: "a", status: "" }), false);
  assert.equal(diffGitState({ head: "a", status: "" }, { head: "b", status: "" }), true);
  assert.equal(diffGitState({ head: "a", status: "" }, { head: "a", status: " M f\n" }), true);
  assert.equal(diffGitState(null, { head: "a", status: "" }), false, "unavailable pre -> no detection");
  assert.equal(diffGitState({ head: "a", status: "" }, null), false, "unavailable post -> no detection");
});

// --- git mutation detection (integration; OS sandbox disabled via helper default) ---

test("S8: an advisory run that writes into the consulted repo is flagged workspaceMutated + warned", { skip: !hasGit() }, async () => {
  const repo = makeGitRepo();
  const child = startBridge({ fakeBin: "fake-agy-mutates.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "advise", cwd: repo } },
  });
  setTimeout(() => child.stdin.end(), 1500);
  const responses = await responsesP;

  const r = responses.find((x) => x.id === 2);
  assert.ok(r && r.result, "got a result");
  assert.equal(r.result.workspaceMutated, true, "mutation surfaced on the result");
  assert.ok(/WORKSPACE MUTATION DETECTED/.test(r.result.content[0].text), "warning prepended to text");
});

test("S9: a clean advisory run carries no workspaceMutated flag", { skip: !hasGit() }, async () => {
  const repo = makeGitRepo();
  const child = startBridge({ fakeBin: "fake-agy.sh" });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "advise", cwd: repo } },
  });
  setTimeout(() => child.stdin.end(), 1500);
  const responses = await responsesP;

  const r = responses.find((x) => x.id === 2);
  assert.ok(r && r.result, "got a result");
  assert.equal("workspaceMutated" in r.result, false, "no mutation flag on a clean run");
});

test("S10: darwin Seatbelt run redirects npm/XDG into a writable per-run temp dir, denies outside writes, and cleans up", {
  skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"),
}, async () => {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdg-s10-"));
  const fakeAgy = path.join(probeDir, "fake-agy-seatbelt.js");
  // Choose a path outside ~/.gemini and outside Seatbelt-allowed temp dirs to verify writes are denied.
  const repoReal = fs.realpathSync(path.resolve(__dirname, ".."));
  const inAllowedTmp = repoReal.startsWith("/private/tmp") || repoReal.startsWith("/private/var/folders");
  const deniedBase = inAllowedTmp ? os.homedir() : repoReal;
  const deniedTarget = path.join(deniedBase, `.deliberation-seatbelt-probe-${process.pid}`);
  fs.writeFileSync(
    fakeAgy,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.includes("--help")) { console.log("--model"); process.exit(0); }
const npmCache = process.env.npm_config_cache || "";
const xdgData = process.env.XDG_DATA_HOME || "";
fs.writeFileSync(path.join(npmCache, "ok"), "1");
fs.writeFileSync(path.join(xdgData, "ok"), "1");
let deniedCode = null;
try { fs.writeFileSync(${JSON.stringify(deniedTarget)}, "nope"); } catch (e) { deniedCode = e.code; }
console.log(JSON.stringify({
  npmCache,
  updateNotifier: process.env.npm_config_update_notifier,
  xdgData,
  xdgCache: process.env.XDG_CACHE_HOME,
  xdgState: process.env.XDG_STATE_HOME,
  deniedCode,
}));
`,
    { mode: 0o755 }
  );
  const child = startBridge({
    env: {
      AGY_BIN: fakeAgy,
      DELIBERATION_DISABLE_OS_SANDBOX: "0",
      NPM_CONFIG_CACHE: "/should/be/overridden",
      XDG_DATA_HOME: "/should/be/overridden",
    },
  });
  try {
    const responsesP = collectResponses(child);
    send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    send(child, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "gemini", arguments: { prompt: "check sandbox", cwd: probeDir } },
    });
    setTimeout(() => child.stdin.end(), 2000);
    const responses = await responsesP;
    const r = responses.find((x) => x.id === 2);
    assert.ok(r && r.result && !r.result.isError, `expected success, got: ${JSON.stringify(r)}`);
    const report = JSON.parse(r.result.content[0].text.trim());
    const cacheRoot = path.dirname(report.npmCache);
    assert.match(path.basename(cacheRoot), /^deliberation-agy-sandbox-/, "redirected into per-run sandbox root");
    assert.equal(report.updateNotifier, "false");
    assert.equal(report.xdgData, path.join(cacheRoot, "xdg-data"));
    assert.equal(report.xdgCache, path.join(cacheRoot, "xdg-cache"));
    assert.equal(report.xdgState, path.join(cacheRoot, "xdg-state"));
    assert.equal(report.deniedCode, "EPERM", "Seatbelt still blocks writes outside ~/.gemini and tmpdir");
    assert.equal(fs.existsSync(cacheRoot), false, "per-run sandbox cache root cleaned up after exit");
  } finally {
    try { fs.unlinkSync(deniedTarget); } catch (_) {}
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
});

function hasGit() {
  try { require("node:child_process").execFileSync("git", ["--version"], { stdio: "ignore" }); return true; }
  catch (_) { return false; }
}

function makeGitRepo() {
  const { execFileSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdg-repo-"));
  const opts = { cwd: dir, stdio: "ignore" };
  execFileSync("git", ["init"], opts);
  execFileSync("git", ["config", "user.email", "t@t.t"], opts);
  execFileSync("git", ["config", "user.name", "t"], opts);
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed");
  execFileSync("git", ["add", "."], opts);
  execFileSync("git", ["commit", "-m", "seed"], opts);
  return dir;
}

// --- non-answer floor ---
// agy sometimes exits 0 having printed only a preamble ("I will begin by finding the
// repository directory...") instead of an answer. Any non-empty stdout used to count as
// a full answer, so that stub reached the caller as a real opinion.

test("MA1: stdout below the answer floor is an `empty` error, not a success", async () => {
  // The fixture prints "FAKE AGY OK" (11 chars); the suite default disables the floor,
  // so this test opts back in with an explicit 80-char floor (the pre-#180 default).
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { GEMINI_MIN_ANSWER_CHARS: "80" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true, "short stub must not pass as an answer");
  assert.equal(r.result.errorKind, "empty");
  assert.equal(r.result.retryable, true, "retryable so callProvider redoes it once");
  assert.match(r.result.content[0].text, /answer floor/);
});

test("MA2: GEMINI_MIN_ANSWER_CHARS=0 disables the floor (escape hatch)", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { GEMINI_MIN_ANSWER_CHARS: "0" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(!r.result.isError, "floor off: " + JSON.stringify(r.result));
  assert.equal(r.result.content[0].text, "FAKE AGY OK");
});

test("MA3: output at or above the floor still succeeds", async () => {
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { GEMINI_MIN_ANSWER_CHARS: "5" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(!r.result.isError, "11 chars clears a 5-char floor: " + JSON.stringify(r.result));
});

test("MA4: the answer floor also applies on the drain path (validity is not timing-dependent)", async () => {
  // Exempting the drain would mean the SAME stub fails when agy is fast and passes when
  // it is slow. A sub-floor stub recovered after a soft timeout is not an answer either.
  // The fixture streams a partial line, sleeps past the soft timeout, then exits 0 with
  // "RECOVERED ANSWER OK" (19 chars) - a clean drain recovery that is under the floor.
  const child = startBridge({
    fakeBin: "fake-agy-timeout-recover.sh",
    env: { GEMINI_MIN_ANSWER_CHARS: "80", FAKE_AGY_SLEEP: "1" },
  });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", timeout: 300, "recovery-grace": 5000 } },
  });
  setTimeout(() => child.stdin.end(), 7000);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true, "a sub-floor stub must not recover as success");
});

test("MA5: a drain recovery ABOVE the floor still succeeds with recovered:true", async () => {
  const child = startBridge({
    fakeBin: "fake-agy-timeout-recover.sh",
    env: { GEMINI_MIN_ANSWER_CHARS: "5", FAKE_AGY_SLEEP: "1" },
  });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gemini", arguments: { prompt: "hi", timeout: 300, "recovery-grace": 5000 } },
  });
  setTimeout(() => child.stdin.end(), 7000);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(!r.result.isError, "19 chars clears a 5-char floor: " + JSON.stringify(r.result));
  assert.equal(r.result.content[0].text, "RECOVERED ANSWER OK");
});

test("MA6: a terse real answer passes the DEFAULT floor (#180: `Sag nur: ok` -> `ok`)", async () => {
  // Issue #180: the reporter's smoke prompt made agy print "ok" (2 chars, exit 0) and the
  // 80-char length floor rejected it as `empty`. A length-only floor cannot tell a terse
  // answer from a stub. `undefined` un-sets the suite's GEMINI_MIN_ANSWER_CHARS=0 default
  // (spawn drops undefined env values) so this exercises the shipped default.
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { GEMINI_MIN_ANSWER_CHARS: undefined, FAKE_AGY_REPLY: "ok" } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "Sag nur: ok" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.ok(!r.result.isError, "terse answer must pass the default floor: " + JSON.stringify(r.result));
  assert.equal(r.result.content[0].text, "ok");
});

test("MA7: an announced-intent preamble still fails the DEFAULT floor as `empty`", async () => {
  // The stub that motivated the floor is caught by CONTENT (opens with "I will ..."), not
  // by length - so dropping the hard length default does not let it back in.
  const preamble = "I will begin by finding the repository directory and reading the relevant files.";
  const child = startBridge({ fakeBin: "fake-agy.sh", env: { GEMINI_MIN_ANSWER_CHARS: undefined, FAKE_AGY_REPLY: preamble } });
  const responsesP = collectResponses(child);
  send(child, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send(child, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi" } } });
  setTimeout(() => child.stdin.end(), 1500);
  const r = (await responsesP).find((x) => x.id === 2);
  assert.ok(r, "got tools/call response");
  assert.equal(r.result.isError, true, "preamble must not pass as an answer");
  assert.equal(r.result.errorKind, "empty");
  assert.match(r.result.content[0].text, /announce intent/);
});

test("S5c: agyShimError turns a shim-only resolution into a missing-cli rejection", () => {
  // AGY_TARGET resolves at module load from the real platform, so this pure helper is the only
  // part of the Windows shim path assertable off Windows. runGemini and the startup gate both
  // route through it - the WIRING is still unverified without a Windows runner.
  const { agyShimError, classifyGeminiError } = require("../server/gemini/index.js");
  assert.equal(agyShimError({ cmd: "/usr/local/bin/agy", shim: false }, "agy"), null);
  assert.equal(agyShimError({ cmd: "agy" }, "agy"), null);
  const err = agyShimError({ cmd: "C:\\npm\\agy.cmd", shim: true }, "agy");
  assert.ok(err instanceof Error);
  assert.equal(err.code, "missing-cli");
  assert.match(err.message, /shell shim/);
  assert.ok(err.message.includes("C:\\npm\\agy.cmd"), "names the shim it found");
  assert.match(err.message, /AGY_BIN/, "names the override");
  // The code must be one classifyGeminiError already understands, or the rejection lands as unknown.
  assert.deepEqual(classifyGeminiError(err.message, err.code), { errorKind: "missing-cli", retryable: false });
});

// --- startup without a usable Gemini (no API key, no agy) ---

// All requests go out in one write at spawn, so they are queued before the boot check finishes.
async function bootWithoutAgy(env = {}) {
  const child = startBridge({ env: { AGY_BIN: "/nonexistent/agy", ...env } });
  const responsesP = collectResponses(child);
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const exit = new Promise((resolve) => child.on("close", resolve));
  child.stdin.on("error", () => {}); // a bridge that exits at boot closes the pipe under us
  child.stdin.end([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi", sandbox: "workspace-write" } } },
  ].map((m) => JSON.stringify(m) + "\n").join(""));
  const responses = await responsesP;
  return { code: await exit, stderr, byId: (id) => responses.find((r) => r.id === id) };
}

test("B1: no key and no agy -> the bridge stays up, lists no tools, and a direct call is missing-cli", async () => {
  const { code, stderr, byId } = await bootWithoutAgy();
  assert.equal(code, 0, "no boot exit(1): the host would report a failed server in every session");
  assert.ok(byId(1).result.serverInfo, "handshake completes");
  assert.deepEqual(byId(2).result.tools, [], "never advertise tools that cannot be served");
  assert.equal(byId(3).result.isError, true);
  assert.equal(byId(3).result.errorKind, "missing-cli");
  assert.match(stderr, /GEMINI_API_KEY/, "stderr still names the fix");
  assert.match(stderr, /No Gemini tools are listed until .* restart/, "stderr explains the empty tool list");
});

test("B2: with an API key a missing agy hides nothing", async () => {
  const { byId } = await bootWithoutAgy({ GEMINI_API_KEY: "test-key" });
  assert.deepEqual(byId(2).result.tools.map((t) => t.name), ["gemini", "gemini-reply"]);
  assert.equal(byId(3).result.errorKind, "missing-cli", "workspace-write still needs agy");
});

test("B3: a missing agy is missing-cli on a read-only run too (sandbox-exec used to mask it as unknown)", async () => {
  const child = startBridge({ env: { AGY_BIN: "/nonexistent/agy", DELIBERATION_DISABLE_OS_SANDBOX: "" } });
  const responsesP = collectResponses(child);
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "gemini", arguments: { prompt: "hi" } } }) + "\n");
  const [r] = await responsesP;
  assert.ok(r, "got a response");
  assert.equal(r.result.errorKind, "missing-cli");
});
