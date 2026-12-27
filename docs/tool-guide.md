# Deliberation tool guide

Host-neutral guidance for any AI coding agent connected to the Deliberation MCP
server (Claude Code, Cursor, Codex, Kiro, Antigravity, Windsurf, Zed, and
others): what the tools do and when to delegate. The per-host skills and Powers
are generated from this file by `scripts/sync-hosts.js`.

## What Deliberation is

A single MCP server that exposes GPT (via the Codex CLI), Gemini (via a Google
AI Studio API key, `GEMINI_API_KEY`; the Antigravity CLI `agy` is an opt-in
fallback), Grok (via the xAI API), local models (Ollama, LM Studio), and
OpenRouter models (400+, advisory) as expert subagents. You stay the primary
agent. When a task benefits from a second opinion or cross-model review, call
one of the tools below, read the result, and apply your own judgment. Every tool
here is ADVISORY: this server reads and reasons, it never edits your files.
(Implementation exists only in the Claude Code plugin's standalone Gemini
bridge, which this server does not expose.)

If no provider answers yet, ask the user to run `npx -y @antonbabenko/deliberation-mcp init`
in a terminal: it finds their keys and CLI logins, writes the config, pings each provider and
runs one short demo consensus. It never prints key values.

### Gemini credentials

Set `GEMINI_API_KEY` (a Google AI Studio key from https://aistudio.google.com/apikey) in
the server's environment and every Gemini call goes to the
Gemini API, model `providers.gemini.apiModel` (default `gemini-flash-latest`). Without a key,
Gemini falls back to the Antigravity CLI (`agy`); `providers.gemini.transport` (`auto` /
`api` / `agy`) pins the choice; `api` never runs `agy` and also reads `GOOGLE_API_KEY`. Before choosing `agy`, read the Antigravity terms
(https://antigravity.google/terms, section 6): they list "Using third party software, tools,
or services to access the Service (e.g. using OpenClaw with Antigravity OAuth)" as a breach
that "may be grounds for suspension or termination of your Antigravity and/or Gemini CLI
accounts". This server drives `agy` as third-party software.

## Tools

Fan-out and single-provider:

- `ask-all` - send one question to GPT, Gemini, Grok, local models, and
  configured OpenRouter models in parallel, get every answer back independently
  (no cross-talk).
- `consensus` - run the FULL multi-round convergence loop server-side with a provider
  arbiter (peer fan-out -> adjudicate -> revise, plus a blind pass per round when
  `consensus.blindVote` is on) and get the converged
  verdict in one call. Depth is `consensus.maxRounds` (config, default 5); pass
  `maxRounds` to override. Pass `synthesizeAlways:true` for a SINGLE arbiter synthesis
  pass instead of the loop (best for open questions): it returns a free-text `synthesis`
  (the enum `verdict` and `converged`/`confidence` are null, `rounds` is 1). Set a concrete
  `consensus.arbiter` (a provider or `openrouter:<alias>`) for the server-side pass; in
  `host` mode the tool returns the opinions for YOU to synthesize. An optional blind
  pre-vote (`consensus.blindVote`) is available on the synthesize path.
- `consensus-step` - drive the loop yourself as the arbiter, one action per call:
  `init` (returns a `sessionId` + blind prompt) -> `record_blind` (your pre-commit
  verdict) -> `dispatch_peers` (the server fans out to the panel) ->
  `submit_adjudication` (your verdict + per-issue accept/dismiss/defer, each dismiss
  needs a reason) -> `submit_revision` (your revised plan), looping until converged
  or the round cap. State is held server-side by `sessionId` (ephemeral).
  `dispatch_peers` may report `droppedProviders[]` - peers the circuit breaker removed
  after 2 consecutive failed rounds, so they are no longer dispatched or billed; print
  them once, and stop listing them as errored. It can also return a TERMINAL
  `status: "unresolved"` with `stopReason` `all-providers-circuit-broken` (every peer
  dropped), `no-providers`, or `budget-exhausted` (`consensus.maxWallMs` spent) - report the reason and
  the `finalReport`, then stop; there is no session left to step.
  When the review is about files, pass the artifact and its sources on `init` as
  `files: [{ path }]` (up to 20, relative to `cwd`, which is then required; duplicates are
  kept once). Every
  `dispatch_peers` reads them fresh (256 KiB per file, 1 MiB in total, UTF-8 text only) and
  attaches the same text to every file-blind voice (Grok, OpenRouter, Bedrock, Ollama,
  LM Studio, Gemini on the API key, and any provider that does not declare it reads the
  repo); voices that read the repo get the path list. An
  unreadable file returns `review-file-invalid` and nothing is sent. Each opinion carries
  `sawFiles` (and `fileNotes` for files its bridge could not attach), and the reply lists
  `fileBlind[]`: responding voices that cannot be shown to have the files (undelivered, or
  their read-only run changed the workspace), plus `reviewFiles[]` (the paths this round
  reviewed) and `workspaceMutated[]` (every voice, errored or not, that changed the
  workspace). An APPROVE from a voice with
  `sawFiles: false` is not evidence that the files were read. Keep context that is not a
  file, or a purely conceptual question, in the `init` `prompt`.
- `ask-gpt` / `ask-gemini` / `ask-grok` / `ask-openrouter` - one question to one
  provider for a single-shot second opinion. When an HTTP provider (Grok, OpenRouter and
  the other model records) could not attach a `files` entry, the result lists it in
  `fileNotes` (`{ id, path, channel, delivered: false, reason }`; a `{dir}` gives one row
  per file, or one row when it matched nothing). These notes never reach the text a consensus
  voice's verdict is parsed from; the standalone OpenRouter and Grok tools add one bounded
  trailing line, `[attachments not delivered: ...]`, to their content text. On `ask-all`,
  `ask-one`, `consensus` and the expert tools, a relative `files` path resolves under `cwd`
  and an absolute path is read where it is (a symlink is refused when its target leaves both
  its own folder and `cwd`), so the HTTP providers get the same files that
  Codex and Gemini read from disk. `ask-all` also lists each voice that answered without some
  of its files in a top-level `warnings[]`. `consensus-step` `init` files are unchanged:
  they must stay inside `cwd` and are read once by the server.
- `panel` - return the exact provider names `ask-all` would dispatch for the current
  config + expert (enabled, healthy built-ins + eligible OpenRouter aliases, fanout cap
  applied), WITHOUT calling them. `unavailable[]` names enabled built-ins, and model records
  whose provider fails its health check (a Bedrock record with no key), that cannot answer
  right now (CLI not on PATH, no credential) with the reason - they are skipped by every
  fan-out, so report them once rather than treating them as errors. `needsLogin[]` names
  panel members that have no login yet but stay on the panel (codex on a fresh machine):
  run `codex-login` and let the user approve BEFORE dispatching, so GPT answers from the first
  call. Pass `for: "consensus"` for the consensus panel. No provider calls and never starts
  a login; the only write is one local dashboard journal line, and only when that journal is on.
  When the local dashboard journal is on (`dashboard.enabled`), it also returns a `runId`
  (the ask-all panel only): pass it to every `ask-one` of that fan-out so the dashboard
  draws them as one run. Optional `prompt` is recorded on that run, never sent to a provider.
- `codex-login` - start (or join) the ChatGPT device login for GPT and return its link and
  one-time code, without asking GPT anything. Show the returned `message` to the user as-is;
  GPT answers once they approve. Call it before a fan-out when `panel.needsLogin` contains
  `codex`, then ask the user to approve and call it again to confirm `authenticated`. Never
  skip a GPT call because GPT looks logged out: with no login, `ask-gpt` / `ask-one codex`
  start the same login and return the same code.
- `ask-one { provider, prompt }` - one question to ONE provider named by `panel`
  (e.g. `codex`, `grok`, `openrouter:<alias>`). The progress pattern: call `panel`, then
  issue one `ask-one` per name **in a single turn** so they run concurrently and each
  result lands independently as it finishes - visible per-provider progress with parallel
  wall-time, instead of the one opaque `ask-all` call. (The single-call `ask-all` still
  works; `ask-one` is the progressive alternative.)
  Pass the returned `fanoutId` to every `ask-one` in that group. It exists even
  with logging disabled, pins panel/settings, rejects duplicates and expires.
  The longest pinned peer limit supplies a shared deadline; each request still
  obeys its own host ceiling. Group expiry/shutdown cancels outstanding members.
  Optional `runId` (from `panel`, also accepted by the `ask-*` tools) joins the call to
  that dashboard run; an id this server's `panel` did not open is ignored.
- `analyze` - read-only run analytics. Reads the opt-in debug log (per-model p50/p95/max
  latency over SUCCESSFUL calls, mean tokens, error rate, reasoning effort) and the session
  store (verdict agreement rate), then returns advisory tuning suggestions (disable a
  slow/redundant model in `ask-all`, lower an OpenRouter model's reasoning, adjust
  `maxFanout`), plus OpenRouter compare links. Two lenses reported side by side - timing and
  agreement are NOT joined. `configuredOnly` (default true) hides models missing from the
  current config so a retired model cannot drive the numbers; `since` (`24h`, `7d`, ...)
  windows both lenses. Needs `debug.enabled` for the timing lens. Writes nothing.
- `doctor` - read-only health check, the same one the Claude Code doctor command runs. Returns
  `{ findings[], summary, paths }`; each finding has `check`, `status`
  (`ok`/`warn`/`fail`/`info`), `message` and an optional `fix`. It covers config validity
  (including unknown top-level keys the schema rejects), provider CLIs and keys (codex with
  its credential source, agy, `XAI_API_KEY`, the OpenRouter key, local provider records), the
  `sessions.persist` / `debug.enabled` flags, the host tool-call cap, the session store, and a
  warning when Gemini runs through the Antigravity CLI (its terms list third-party OAuth
  access as grounds for account suspension; a Gemini API key avoids that). Pass
  `shellSessionsDir` (the dir your shell resolves) to get a path-drift finding. Stat and env
  probes plus `codex --version` only: no provider API calls, no login, writes nothing. Call
  it first when a provider is missing from `panel` or `analyze` comes back empty.
- `ping-models` - one short real call ("reply pong") to every model in `ask-all` or
  `consensus`: the enabled built-ins and every model record with `askAll` or `consensus` on,
  ignoring `routing.maxFanout` and `experts`. Each call uses the model's configured model,
  effort, timeout and `maxTokens` and skips the cache, so it shows a dead key, missing model
  access, a wrong model ID, a too-small `maxTokens` or a too-short timeout. Returns
  `{ results[], unavailable[], summary }`; each result has `name`, `context`, `model`, `reasoningEffort`,
  `timeoutMs`, `maxTokens`, `ms`, `ok`, `errorKind`/`message` on failure, `deadlineMs` and
  `deadlineSource` (the deadline the call ran under and what set it: `own`, `host`, `outer` or
  `shared`), `tokensIn` /
  `tokensOut`, `called` (whether a request was sent) and `reply`/`pong` on success. A CLI with no login is listed as unavailable and
  never logged in. A queued model is not called once the tool call is cancelled or the host
  cap is spent (`errorKind` `cancelled` / `skipped`). Providers run in parallel, models on one provider one at a time. Billed: one
  call per model, plus one retry on a transient error.

Every result carries `provider`, `model`, `text`, `ms` (wall time), and the effective
`reasoningEffort` (real value for HTTP providers; `null` for the Codex CLI and Gemini on
`agy`). HTTP providers (Gemini on the API key, Grok, OpenRouter) also include token `usage`.

Expert personas (pass as the tool, or via the `expert` argument on the fan-out
tools to apply one persona to every delegate):

- `architect` - system design, tradeoffs, complex decisions.
- `plan-reviewer` - check a plan is executable before work starts.
- `scope-analyst` - catch ambiguities and hidden requirements before planning.
- `code-reviewer` - bugs, security holes, maintainability on a diff or file.
- `security-analyst` - threat modeling and vulnerability assessment.
- `researcher` - external libraries, APIs, and best practices, with evidence.
- `debugger` - ranked root-cause hypotheses and the smallest safe fix.
- `writing-editor` - line edits and a rewrite of prose that keep every fact and the author's voice. Use it when writing, reviewing, or updating text someone publishes under their name, including a draft you just wrote for them; pass a voice file or writing samples as evidence. Also use it for landing page, product website, or launch copy, including the headline and lede, even when some strings are pinned: it keeps locked strings verbatim and reports any that fail its reader test under Author decisions instead of skipping them. Pass the audience (who reads it, what they already know) and a source of truth (README, spec) when you have them.

Session tools (only useful when `sessions.persist` is enabled in config; they report
"persistence disabled" otherwise). When on, `consensus`, the host-driven `consensus-step`
loop (on a terminal converged/unresolved transition), and `ask-all` return a `sessionId`.
By default the record stores the question + verdict/issue summaries only; set
`sessions.captureText: true` to also persist each provider's response body (secret-scrubbed
plus a best-effort PII pass). The metrics-only debug log never stores body text either way:

- `session-get { sessionId }` - fetch a recorded run (opinions, verdict, annotations).
- `session-revisit { sessionId }` - re-run the recorded question with the current
  providers/config and save a linked child record. A `consensus` record replays its
  mode (the loop, or a synthesize pass). A `consensus-step` record keeps its files under
  review as `reviewFiles` metadata; a revisit does not attach them again.
- `session-annotate { sessionId, note }` - append a note to a run's audit trail.

There is no list tool: get the `sessionId` from the original run's result, or browse the store dir
(`~/.cache/deliberation/sessions/`). See TECHNICAL.md "Session persistence" for a worked example.

Every fan-out, single-provider, and expert tool takes a `prompt`. Give it full context: the goal, the relevant code
or paths, and any prior attempts. The experts do not share your session, so a
self-contained prompt gets a better answer.

## Performance + debugging (optional)

These apply to every MCP host, not just Claude Code:

- **Per-provider progress** - prefer `panel` + parallel `ask-one` (above) when you want
  to watch each model finish instead of waiting on one opaque `ask-all` call.
- **Orientation auto-attach** - on by default (`"orientation": { "enabled": true }` in
  `config.json`): the server automatically attaches a small repo bundle (AGENTS.md or CLAUDE.md,
  manifests, and README.md, up to `maxFiles` files, default 6, within a `maxBytes`
  content budget, default 16000 bytes, about 4K tokens; a file that does not fit is
  cut and marked as truncated) to file-blind
  providers (Grok, OpenRouter, Bedrock, Ollama, LM Studio and Gemini on an API key) when they carry no files of their own.
  This gives them the same repo grounding that Codex and Gemini on `agy` get by walking the
  filesystem. Set `enabled` to
  `false` to opt out when the repo root holds files you do not want sent to those providers.
  This setting does not cover files passed to `consensus-step` `init`: those go to every
  file-blind voice each round whatever it is. With orientation on, the bundle follows them.
- **Timeouts** - each provider ships its own ceiling (codex 600s, gemini 300s, grok 180s,
  OpenRouter 180s). Raise them all with `"providers": { "defaults": { "timeout": 600000 } }`;
  override one with `providers.<name>.timeout` (`providers.openrouter.defaults.timeout` for
  OpenRouter), and a pinned model's `models.<id>.timeout` beats both. Read at server start,
  so a change needs a restart. A result that errors with `errorKind: "timeout"` at almost
  exactly the ceiling hit the limit rather than the model stalling. If the host itself caps
  tool calls (`MCP_TOOL_TIMEOUT`; Claude Code on the web sets 60000), every ceiling is clamped
  5s under it and the timeout message names the cap. Hosts that take a per-server `timeout`
  in the MCP server entry (Claude Code does, ahead of `MCP_TOOL_TIMEOUT`) get it from the
  server config - the Claude Code plugin manifest declares 1800000 and mirrors it into the
  server env so the clamp follows the real cap; on other hosts raise the cap where the host
  is launched, not in `config.json`.
- **OpenRouter with only a key** - with `OPENROUTER_API_KEY` set and no OpenRouter record in
  `models` (or no config file), a built-in panel of `z-ai/glm-5.3-flashx` (default for a
  bare `ask-openrouter`), `openai/gpt-6.1-sol` and `google/gemini-3.8-flash` takes part in
  `ask-all` and `consensus`; `openrouter-list` marks those records `builtin: true`. Any
  OpenRouter record in `models` replaces the panel; `providers.openrouter.enabled: false`
  turns it off.
- **Disabled providers** - `providers.<name>.enabled: false` turns a provider off for every
  tool. Fan-out tools leave it out; `ask-gpt` / `ask-gemini` / `ask-grok` / `ask-openrouter`,
  `ask-one` and the standalone bridges return `errorKind: "disabled"` (not retried) without
  calling it, and the message names the key and config file that turn it back on. Read per call.
  `openrouter-list` still answers (it reads the config and calls nothing).
- **Model records** - `providers.openrouter.defaults` (preset, reasoning efforts, temperature)
  and a caller's `preset` apply to `provider: "openrouter"` records only. Bedrock records fall
  back to `providers.bedrock.defaults` (efforts, temperature, `maxTokens`, `timeout`) for any
  field they do not set; Ollama and LM Studio records use their own fields. A record's `maxTokens` sets the output limit
  (`max_completion_tokens` on Bedrock, `max_tokens` elsewhere); AWS documents at least 8192
  for Amazon Ergo-1.0, and reviews need more (start at 32768). An empty completion from any OpenAI-compatible provider
  fails with `errorKind: "parse"` and names `finish_reason`. A record whose provider is
  unhealthy (Bedrock with no key) is listed in `panel.unavailable` and takes no
  `routing.maxFanout` slot; a keyless proxy behind `providers.openrouter.apiBase` counts as
  healthy without `OPENROUTER_API_KEY`. `providers.bedrock.apiKeyCommand` names a program that
  prints the Bedrock key; the server runs it again when Bedrock rejects the key, so a short-term
  key can expire without a restart.
- **Cut-off answers** - a result with `truncated: true` stops before its end, usually at the output
  limit. It is not an error and its text is partial: say so when you use it, and suggest a higher
  `maxTokens` on the model record. `warnings[]` names each such voice. In consensus a cut-off review
  can object but not approve: without an objection it becomes a failed voice with
  `errorKind: "truncated"`. HTTP providers only; Codex and `agy` do not report it.
- **OpenRouter presets** - set presets by ID via `providers.openrouter.preset`, `providers.openrouter.defaults.preset`, or `models.<id>.preset` (or pass `preset` directly) to apply upstream provider routing rules (such as price-based sorting to save cost, or automatic fallback routing) and parameter defaults.
- **Retries** - a failed call is retried once, and only for `network`, `rate-limit` (waiting
  for the upstream's `Retry-After`), and `empty` (a provider that exited clean but returned a
  stub instead of an answer). `timeout` and auth/config errors are not retried.
- **Debug log** - set `"debug": { "enabled": true }` in `config.json` to append one JSON
  line per provider call and per consensus round to `<XDG cache>/deliberation/debug.jsonl`
  (override with `DELIBERATION_DEBUG_LOG`). It records latency, reasoning effort, HTTP
  token usage, and voting/approval outcomes - never prompts, responses, or issue text.
  OFF by default.
- **Problems log** - set `"debug": { "problems": { "enabled": true } }` to append one JSON
  line per attachment a voice did not receive (path and reason) and per failed provider
  call (`errorKind`, `errorCode`; no error text, which can echo the prompt) to
  `<XDG cache>/deliberation/problems.jsonl` (override with `debug.problems.path` or
  `DELIBERATION_PROBLEMS_LOG`). It works without `debug.enabled`, so you can watch it, for
  example with `tail -f`, for failures a session did not show. It never records prompts or
  answers, but it does record file paths. OFF by default. The standalone
  bridge tools (`openrouter`, `grok`, `gemini`) do not write it.
- **Dashboard** - set `"dashboard": { "enabled": true }` in `config.json` to journal every
  run to `<XDG cache>/deliberation/runs/` (override with `DELIBERATION_RUNS`), then run
  `deliberation-mcp dashboard` (or `node server/mcp/index.js dashboard` from a checkout) and
  open the printed `http://127.0.0.1:<port>/?t=<token>` URL. It is a read-only browser view
  of live and past runs as state graphs, with config, provider health, stats, and an Analyzer
  (drop candidates, per-project health, request size vs timeouts; every run records its
  calling project from the tool's `cwd`, grouped by git remote `org/repo` with each checkout
  as a workspace). `deliberation-mcp dashboard --stop` stops it. Loopback
  only, token-protected; `dashboard.capture` is `metadata` (default) or `content` (prompts
  and responses, secret-scrubbed), and PII is redacted in the browser unless
  `dashboard.showPII`. Needs a browser on the same machine. OFF by default.
- **Live progress notifications** - the server declares the MCP `logging` capability and
  emits `notifications/message` per provider as it settles during a fan-out. Hosts that
  render server log notifications mid-call show this automatically (Claude Code does not -
  hence the `panel` + `ask-one` pattern there).

## When to delegate

- Reviewing a plan or an architecture decision before you commit to it.
- A security review of auth, untrusted input, or a new endpoint.
- A second opinion when you are unsure, or after a fix has failed twice.
- Cross-model consensus on a high-stakes or contested call.

Skip delegation for simple edits, the first attempt at a fix, and trivial
questions you can answer directly.

**Time-sensitive questions.** Every delegate prompt already carries today's UTC
date and a rule not to call an unrecognized model, tool, or version
non-existent. Delegates still cannot look anything up (Grok and OpenRouter have
no tools). When the question turns on latest or current versions, pricing, a
roadmap, or whether a model or tool exists, verify it first with whatever
retrieval this host has, and put the facts in the delegation prompt with their
as-of date and source.

## Config history and human display

Runs pin a sanitized effective config snapshot and full SHA-256 `configId`, plus
runtime/activation IDs. Config history persists only when debug, sessions or
dashboard telemetry is enabled. Dashboard manifests require journaling; they
report observed runtimes, not a complete inventory. Recently observed heartbeats
are not process-liveness proof. Restart-only edits appear as pending settings.

Use `analyze {groupBy:"config", since:"24h"}` for historical config groups; narrow
with full `configId` or `unknown`, and optionally `activationId`. Stats uses the
same intersecting filters, selecting whole runs by start time. Missing CLI usage
is unknown, not zero; cached results are reuse, not fresh samples or token spend.
Recommendations are advisory and scoped to config/workload/settings cohorts.

For human reports render `openrouter:<alias>` as `or:<alias>`, retaining canonical
IDs in tool arguments and stored data. Round durations >=1s to whole seconds
with minute/hour carry; keep milliseconds below 1s. Show effective Ask effort and
Consensus effort separately; CLI-inherited values remain unknown.

`routing.timeoutPolicy` defaults to `longest-peer` for parallel peer dispatch,
intentionally extending shorter configured caps up to the longest selected cap.
Set `per-provider` to retain individual limits. Host and consensus budgets always
win; retries consume the same absolute deadline. Single calls and sequential
arbiter phases retain their own limits.

## Updating

If you run the standalone server via `npx -y @antonbabenko/deliberation-mcp`,
each fresh resolve picks up the latest published version. `npx` caches resolved
packages, so if you keep getting an old build, clear the cached copy (steps below)
or pin/refresh the version in your host's MCP config.
(The Claude Code plugin manifest is a separate mechanism and does not affect
non-Claude hosts.)

The npm package ships the server only, not the repository's `scripts/` folder.
After an update:

```bash
# stop the dashboard; prints "no running dashboard" if none runs
npx -y @antonbabenko/deliberation-mcp dashboard --stop
# drop the cached old build of this package (macOS, Linux)
find ~/.npm/_npx -type d -path '*/@antonbabenko/deliberation-mcp' -prune -exec rm -rf {} +
```

On Windows, `dashboard --stop` is not supported: close the dashboard process first, then
delete the `@antonbabenko\deliberation-mcp` folders under `%LocalAppData%\npm-cache\_npx`.

Then restart the Deliberation MCP server in your host, or restart the host. The
`reload-mcp` skill or command (Codex, Antigravity, OpenCode) gives the same steps.
In a clone of the Deliberation repository, `bash scripts/commands/reload-mcp.sh` clears the cached package, restarts the dashboard
and audits the running Deliberation processes.

If you use the dashboard, start it again on the new version with
`npx -y @antonbabenko/deliberation-mcp dashboard`.
