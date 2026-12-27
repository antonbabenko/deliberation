"use strict";
// providers.bedrock.apiKeyCommand: a program that prints a key, run without a shell, cached in
// memory, and run again once when Bedrock rejects the key.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const bridge = require("../server/openrouter/index.js");
const { makeKeyCommand } = require("../core/key-command.js");
const { makeOpenAICompatibleProvider } = require("../core/providers/openai-compatible.js");
const { validateConfig } = require("../server/openrouter/config.js");
const { publicConfig } = require("../server/dashboard/server.js");

const node = (/** @type {string} */ code) => [process.execPath, "-e", code];

/** A provider whose endpoint accepts only the keys in `good`; `keys` are what the command prints, in order. */
function rig(/** @type {string[]} */ keys, /** @type {string[]} */ good, status = 403) {
  /** @type {string[]} */ const sent = [];
  let runs = 0;
  const keyCommand = makeKeyCommand(["x"], { run: async () => { await new Promise((r) => setImmediate(r)); return keys[Math.min(runs++, keys.length - 1)]; } });
  const fetchImpl = async (/** @type {any} */ _u, /** @type {any} */ o) => {
    const key = o.headers.Authorization.replace("Bearer ", "");
    sent.push(key);
    const ok = good.includes(key);
    return { ok, status: ok ? 200 : status, headers: new Map(), text: async () => (ok ? JSON.stringify({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }) : "expired") };
  };
  const provider = makeOpenAICompatibleProvider({
    name: "bedrock", apiBase: "http://x", apiKeyEnv: "BK_TEST_UNSET", keyCommand, resolveModel: () => "m",
    bridge: { ...bridge, callOpenRouter: (/** @type {any} */ a) => bridge.callOpenRouter({ ...a, fetchImpl }) },
  });
  return { provider, sent, runs: () => runs };
}

test("KC1: the key is fetched once, reused, and refreshed once when rejected", async () => {
  const good = ["k1"];
  const r = rig(["k1", "k2"], good);
  assert.deepEqual(await r.provider.health(), { ok: true });
  assert.equal(r.runs(), 0, "health does not run the command");
  await r.provider.ask({ prompt: "p" });
  await r.provider.ask({ prompt: "p" });
  assert.equal(r.runs(), 1);
  good[0] = "k2"; // k1 expired
  assert.equal((await r.provider.ask({ prompt: "p" })).isError, false);
  assert.deepEqual(r.sent, ["k1", "k1", "k1", "k2"]);
  assert.equal(r.runs(), 2);
});

test("KC2: a rejected fresh key is an auth error, with no endless retry", async () => {
  const two = rig(["k1", "k2"], [], 401);
  const e = /** @type {any} */ (await two.provider.ask({ prompt: "p" }));
  assert.equal(e.errorKind, "auth");
  assert.deepEqual(two.sent, ["k1", "k2"]);
  const same = rig(["k1"], []);
  assert.equal(/** @type {any} */ (await same.provider.ask({ prompt: "p" })).errorKind, "auth");
  assert.deepEqual(same.sent, ["k1"], "the same key again is not worth a second request");
  const other = rig(["k1", "k2"], [], 500);
  await other.provider.ask({ prompt: "p" });
  assert.equal(other.runs(), 1, "only 401 and 403 refresh the key");
});

test("KC3: parallel calls share one command run, also on refresh", async () => {
  const r = rig(["old", "new"], ["new"]);
  const out = await Promise.all([1, 2, 3].map(() => r.provider.ask({ prompt: "p" })));
  assert.ok(out.every((o) => !o.isError));
  assert.equal(r.runs(), 2);
});

test("KC4: a per-request key wins and never runs the command", async () => {
  const r = rig(["k1"], ["tenant"]);
  assert.equal((await r.provider.ask({ prompt: "p", apiKey: "tenant" })).isError, false);
  assert.equal(/** @type {any} */ (await r.provider.ask({ prompt: "p", apiKey: "bad" })).errorKind, "auth");
  assert.equal(r.runs(), 0);
});

test("KC5: the real runner trims output, uses no shell, and does not run in the project directory", async () => {
  assert.equal(await makeKeyCommand(node("console.log('  abc  ')")).get(), "abc");
  assert.equal(await makeKeyCommand([...node("console.log(process.argv[1])"), "$HOME;x"]).get(), "$HOME;x");
  const cwd = await makeKeyCommand(node("console.log(Buffer.from(process.cwd()).toString('hex'))")).get();
  assert.equal(fs.realpathSync(Buffer.from(cwd, "hex").toString()), fs.realpathSync(os.homedir()));
});

test("KC6: a failing command is an auth error that shows none of its output or arguments", async () => {
  const failing = /** @type {[string[], RegExp][]} */ ([
    [node("console.log('SECRET');console.error('SECRET');process.exit(3)"), /apiKeyCommand failed \(exit code 3\)/],
    [node(""), /printed no key/],
    [node("console.log('SECRET one');console.log('two')"), /more than one word/],
    [[path.join(os.tmpdir(), "no-such-program-xyz")], /ENOENT/],
  ]);
  for (const [argv, re] of failing) {
    await assert.rejects(makeKeyCommand(argv).get(), (/** @type {any} */ e) => {
      assert.equal(e.code, "missing-auth");
      assert.match(e.message, re);
      assert.doesNotMatch(e.message, /SECRET/);
      return true;
    });
  }
});

test("KC7: a failed run is not remembered", async () => {
  let n = 0;
  const kc = makeKeyCommand(["x"], { run: async () => { if (n++ === 0) throw new Error("boom"); return "k"; } });
  await assert.rejects(kc.get());
  assert.equal(await kc.get(), "k");
});

test("KC8: config accepts an argument list and drops anything else without printing it", () => {
  const load = (/** @type {any} */ apiKeyCommand) => validateConfig({ version: 1, providers: { bedrock: { apiKeyCommand } } }, {});
  assert.deepEqual(load(["cat", "/k"]).resolved.providers.bedrock.apiKeyCommand, ["cat", "/k"]);
  for (const bad of ["cat SECRET", [], ["", "SECRET"], ["cat", 1], [" "]]) {
    const out = load(bad);
    assert.equal(out.ok, true);
    assert.equal(out.resolved.providers.bedrock.apiKeyCommand, undefined);
    const w = out.resolved.consensusWarnings.filter((/** @type {string} */ x) => x.includes("apiKeyCommand"));
    assert.equal(w.length, 1);
    assert.doesNotMatch(w[0], /SECRET/);
  }
});

test("KC9: the dashboard config view shows the program, not its arguments", () => {
  const out = publicConfig({ providers: { bedrock: { apiKeyCommand: ["vault", "--token=SECRET"] } } }, {});
  assert.deepEqual(out.providers.bedrock.apiKeyCommand, ["vault", "(1 argument hidden)"]);
  assert.equal(out.providers.bedrock.apiKeyEnv, undefined, "the variable is not used, so it is not reported as missing");
});

test("KC10: no request goes out once the key took the whole timeout or the call was cancelled", async () => {
  let sent = 0;
  const slow = makeOpenAICompatibleProvider({
    name: "bedrock", apiBase: "http://x", apiKeyEnv: "", resolveModel: () => "m",
    keyCommand: makeKeyCommand(["x"], { run: () => new Promise((r) => setTimeout(r, 30, "k")) }),
    bridge: { ...bridge, callOpenRouter: async () => { sent++; return { text: "hi" }; } },
  });
  const late = /** @type {any} */ (await slow.ask({ prompt: "p", timeoutMs: 5 }));
  assert.equal(late.errorKind, "timeout");
  const ac = new AbortController();
  ac.abort();
  assert.equal(/** @type {any} */ (await slow.ask({ prompt: "p", signal: ac.signal })).errorKind, "timeout");
  assert.equal(sent, 0);
});

test("KC11: an argument the OS cannot take is reported without the argument", async () => {
  await assert.rejects(makeKeyCommand([process.execPath, "SECRET\0x"]).get(), (/** @type {any} */ e) => {
    assert.equal(e.code, "missing-auth");
    assert.match(e.message, /ERR_INVALID_ARG_VALUE/);
    assert.doesNotMatch(e.message, /SECRET/);
    return true;
  });
});

test("KC12: a program that ignores SIGTERM is killed at the limit, and the next call runs it again", async () => {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keycmd-")), "ran");
  const code = `const fs=require("fs");if(fs.existsSync(process.argv[1]))console.log("k2");else{fs.writeFileSync(process.argv[1],"");process.on("SIGTERM",()=>{});setInterval(()=>{},1000)}`;
  const kc = makeKeyCommand([...node(code), marker], { timeoutMs: 1500 });
  await assert.rejects(kc.get(), /stopped after 1\.5s/);
  assert.equal(await kc.get(), "k2");
});

test("KC13: without a key command the configured timeout reaches the bridge unchanged", async () => {
  /** @type {any} */ let seen;
  const p = makeOpenAICompatibleProvider({
    name: "bedrock", apiBase: "http://x", apiKeyEnv: "", resolveModel: () => "m",
    bridge: { ...bridge, inlineFiles: () => { const end = Date.now() + 5; while (Date.now() < end); return { blocks: [] }; }, callOpenRouter: async (/** @type {any} */ a) => { seen = a; return { text: "hi" }; } },
  });
  await p.ask({ prompt: "p", files: [{ path: "x" }], timeoutMs: 60000, hostBudgetRemainingMs: 50000 });
  assert.equal(seen.timeoutMs, 60000);
  assert.equal(seen.hostBudgetRemainingMs, 50000);
});
