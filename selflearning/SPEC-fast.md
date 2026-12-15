# Faster ox on the Claude Code subscription: spec for slice 3

_Written 2026-12-12. Builds on slices 1 and 2 (`SPEC-gtm.md`, `SPEC-learning.md`). Branch
`feat/fast-engine`, cut from `feat/learning-loop`._

## Goal

Make `ox`'s small harnesses faster per job than they are today, without a paid API: Claude is
still reached only through the `claude` command and the user's subscription. Then measure the
result against the old way and against Claude Code's own loop, on the same day and machine.

## Why it is slow today (measured 2026-12-08)

Arm B: median 6.6 s wall per job, 3.7 s of it model time. About 2.9 s per job is overhead,
mostly one new `claude` process started for every step. Arm C adds a classifier call (10.1 s).
Drafting jobs spend extra steps fetching data the runner could fetch in code.

## What is built

1. **Session engine** (`ox-ts/src/claude-session.ts`), chosen with `--engine claude-session`
   (cycle) or `OX_ENGINE=claude-session` (ox). One `claude` process per job, kept open with
   `-p --input-format stream-json --output-format stream-json --include-partial-messages
   --verbose`, plus the same isolation flags the current engine uses (`--safe-mode
   --strict-mcp-config --disable-slash-commands --no-session-persistence --tools ""
   --system-prompt-file <file> --model <alias>`, run in an empty temp folder, `claude.exe`
   spawned directly on Windows). Each step sends only what is new since the last step
   (tool results, or the retry note) as one user message; Claude Code keeps the history.
   If the messages are not a continuation of the open session (new system prompt, or history
   that does not extend the last one) it closes that process and opens a new one.
   It must expose `close()`; the job runner calls it in a `finally`. A process is also killed on
   the per-call timeout, on parse failure that cannot be recovered, and on process exit. No
   `claude` process may outlive its job.
2. **Time to first token.** Both Claude engines report, per step, `ttftMs` (from sending the
   step to the first streamed text) and the session engine reports `startMs` (process start to
   ready, once per job). The old engine reports `ttftMs` as its full wall time per call, since
   it does not stream; the report says so. `RunRow` gains `ttftMs` (first step of the job) and
   `startMs`.
3. **Prefetch in code** for fast harnesses. Before the model starts, the runner calls the tools
   itself and puts the results in the job prompt:
   - `first_touch`: `lead_get`, `research`, `voice_examples`; the model gets `draft_create` only.
   - `follow_up`: `lead_get`, `voice_examples`; the model gets `draft_create` only.
   - `report`: `lead_list` and `lead_get` for every lead in stage `hot`; the model gets
     `report_write` only.
   - `triage`: unchanged (already no tools).
   These are new harness files in `selflearning/harnesses-fast/` (same names, `version: 0`),
   with prompts that say the data is already given. Guardrails are unchanged: they live in the
   tools' code.
4. **Shorter answer format** for the Claude engines: a tool step may be `{"calls":[...]}`
   without `text`; a final step may be `{"text":"..."}` without `calls`. The protocol prompt is
   shortened to say so. The old long form is still accepted.
5. **Arm F** in `bench/cycle.ts`: small harness from `harnesses-fast/`, chosen by job type in
   code (no classifier), with prefetch. It runs on whichever engine `--engine` names.
6. **Parallel jobs** for ox arms: `--concurrency <n>` (default 1). Jobs of one cycle run up to
   n at a time, except the report job, which runs after all others finish. Tool calls on one
   world are serialised by a lock so files are never written by two jobs at once, and each
   job's check only looks at its own lead (and the report job at reports). Arms N and X ignore
   the flag and stay at 1. Before starting, the cycle prints free memory; if free memory is below
   1.5 GB it lowers concurrency to 1 and says so.

## Acceptance criteria

| # | Outcome | How it is shown |
|---|---|---|
| 20 | Existing behaviour intact | `bun test` in `ox-ts` and `selflearning` passes; all old tests still pass |
| 21 | The session engine keeps one process per job | Test with a fake process: a 3-step job starts one process, sends 3 user messages, each holding only the new part; a non-continuation starts a second process; `close()` ends the process |
| 22 | No process outlives a job | Test: a job that throws mid-turn and one that times out both leave the fake process killed. Live: after the run, no `claude` process started by the run is still alive (checked by PID) |
| 23 | Prefetch keeps the jobs correct | Fake-engine cycle with `--arms F` solves 13/13; tests show the fast harnesses expose only the tools listed above and the prompt holds the prefetched data |
| 24 | Short answer format parses | Tests: `{"calls":[…]}` and `{"text":"…"}` parse; the old form still parses; garbage still triggers one retry |
| 25 | Parallel jobs are safe | Fake-engine cycle with `--concurrency 3` gives the same solved results and the same final world (leads, drafts, outbox) as `--concurrency 1`; report job runs last |
| 26 | Live comparison runs | `bun bench/cycle.ts --engine claude --model haiku --arms B,N --repeats 3` and `bun bench/cycle.ts --engine claude-session --model haiku --arms B,F --repeats 3` (plus one F run with `--concurrency 2` if free memory allows) all exit 0, outboxes empty, no do-not-contact draft |
| 27 | Report shows speed honestly | `report.html`/`summary.json` show per arm and engine: solved, tokens per solved, median and p90 wall seconds per job, median time to first token, median process start, steps, and whole-cycle wall time; the method section says which engine each arm used and that old-engine TTFT is the full call |

Speed and quality outcomes are results to report, not pass/fail gates: the report must say
plainly whether F is faster than B, whether it matches N, and whether solved count dropped.

## Out of scope

- Any paid API or API key. Native tool calling.
- Changing the learning loop, except that it may use the new engine if asked.
- Merging, pushing, or a PR.

## Known limits

- The session engine still sends ox's tool calls as text JSON, so tokens stay comparable to
  arms A–C, not to a native API.
- Three repeats are more than one, but still a small sample.
- Prefetch moves work from the model to code; a fair comparison counts the job's whole wall
  time, including the prefetch.

## Addition, 2026-12-12: fixes after the first live comparison

Found in the live run: arm F missed "draft names the company" 5 times in 4 cycles (others 2 in 3);
an arm N job hung 10,687 s despite its 300 s limit (internet outage); the combined report says
"Each arm ran once".

1. **Company name.** First find out from the failed drafts in `results/session` and
   `results/session-c2` why the name was missed (left out, misspelt, shortened, or a check that is
   too strict). Then fix it at the cause: a prompt or prefetch layout change, and for arm F a
   code check in `draft_create` that refuses a first-touch or follow-up draft whose body does not
   contain the lead's company as the record spells it, saying why, so the model can fix it in the
   next step. Arms A, B, C, N and X keep today's tool behaviour so the baseline stays the same.
   The check in `checks.ts` must not be loosened.
2. **Hard time limit for arm N/X jobs.** A job of Claude Code's own loop must end within its
   limit even if a child process holds the output pipes or the PC paused: kill the whole process
   tree it started (by PID, children included, never other processes) and stop waiting on its
   pipes, then record the row as failed with a time-limit reason.
3. **Report text.** The method section states the real number of cycles per arm.

| # | Outcome | How it is shown |
|---|---|---|
| 28 | Cause of the misses is written down | The builder's report quotes the failed drafts' relevant lines and names the cause |
| 29 | Name check works | Tests: arm F's `draft_create` refuses a body without the company and accepts one with it; other arms unchanged |
| 30 | F keeps its speed and solves at least as many as B | Live: `bun bench/cycle.ts --engine claude-session --model haiku --arms F --repeats 3` solves ≥ 37/39, median wall per job still below N's 4.5 s, outbox empty |
| 31 | The hang cannot recur | Test: a fake Claude Code run whose child keeps the pipe open past the limit ends within limit + 5 s, and the child is killed |
| 32 | Report text right | A combined report with 3 repeats says 3 cycles, not "once" |
