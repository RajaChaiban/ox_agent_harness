# selflearning: a simulated outreach cycle for ox

This folder runs `ox` through one full email-outreach cycle on an invented set of leads and
replies, three ways: one general harness (arm A), small per-job harnesses with the job given
(arm B), and small harnesses behind a classifier (arm C). It then writes a report comparing
tokens, steps and time per solved item. The spec is `SPEC-gtm.md`; the plan is `PLAN.md`.

**Nothing here reads or sends real email.** The leads, companies and addresses are invented
(all on `.example` domains), the "inbox" and "outbox" are JSON files in a run folder, and the
send tool refuses anything the owner has not approved. In this slice nothing approves drafts,
so a correct cycle sends nothing.

## Run it

From this folder:

```
bun bench/cycle.ts --engine fake
bun bench/cycle.ts --engine claude --model haiku
```

- `--engine fake` uses a scripted engine, no model and no network. It shows that the whole
  pipeline works; its token numbers mean nothing.
- `--engine claude` uses the `claude` command as the model, one process per step, with Claude
  Code's own tools switched off. It uses your Claude subscription's allowance and takes a
  while: 39 items, several model calls each, one at a time.
- `--arms A,B,C` picks the arms (default these three). `--out <folder>` picks the run folder.
  `--only <itemId>` runs a single item, for example `--only new-1`.
- Arms `N` and `X` (`--arms N,X`, only with `--engine claude`) run the same items through
  Claude Code's own loop instead of `ox`'s, for comparison. N gets the general harness prompt
  and only the outreach tools; X keeps Claude Code's default prompt and built-in tools, with only
  the outreach tools allowed to run. Both reach the tools through `gtm/mcp-server.ts`, a small
  local tool server, so the same rules apply. With `--engine fake` these arms are skipped.
  Each of their jobs has a hard 300-second limit: at the limit the `claude` process and every
  process it started are killed by process id (nothing else), the runner stops waiting on their
  output after a second, and the row is recorded as failed with "time limit … reached".

- `--world train|holdout` picks the set of leads (default `train`), `--repeats <n>` runs each
  arm that many times on fresh worlds, and `--harness-dir <dir>` uses the harness files in a
  folder in place of the hand-written ones of the same name.

## The faster engine, arm F and parallel jobs

```
bun bench/cycle.ts --engine claude-session --model haiku --arms B,F --repeats 3
bun bench/cycle.ts --engine claude-session --model haiku --arms F --concurrency 2
```

- `--engine claude-session` keeps one `claude` process open for each job (stream-json in and
  out) and sends it only what is new each step, instead of starting a process per step. It has
  the same isolation as `--engine claude`, uses a shorter answer format (`{"calls":[...]}` or
  `{"text":"..."}`), and closes the process when the job ends, fails or times out. `ox` itself
  takes it too: `ox ask --engine claude-session "..."` or `OX_ENGINE=claude-session`.
  `--engine claude` is unchanged and stays the baseline.
- Arm F (`--arms F`) uses the small harnesses in `harnesses-fast/`, picked by job type in code.
  Before the model starts, the runner calls the read tools itself (lead record, research, voice
  examples; the hot leads for the report) and puts the results in the prompt, so the model only
  has the one write tool left. It runs on whichever engine `--engine` names, the fake one included.
  The fetched data starts with the company the email must name, and in arm F only, `draft_create`
  refuses a draft whose body does not contain the lead's company as the record spells it, saying
  so, so the model can fix the draft in its next step. The other arms keep the tools unchanged.
- `--concurrency <n>` (default 1) runs up to n jobs of a cycle at once for ox's arms; the report
  job always runs last, and tool calls on one world take turns behind a lock. Arms N and X stay at
  one. The cycle prints free memory first and drops to 1 below 1.5 GB.
- Each row now has `ttftMs` (time to first token of the job's first step; for `--engine claude`,
  which does not stream, the whole first call), `startMs` (process start, claude-session only)
  and `concurrency`. The report shows, per arm and engine: solved, tokens per solved item, median
  and p90 wall seconds per job, median time to first token, median process start, steps and
  whole-cycle wall time, and says whether F is faster than B, matches N, and kept its solved count.

To compare engines, run each command into its own folder and build one report from both:

```
bun bench/cycle.ts --engine claude --model haiku --arms B,N --repeats 3 --out results/old-engine
bun bench/cycle.ts --engine claude-session --model haiku --arms B,F --repeats 3 --out results/session
bun bench/report.ts --from results/old-engine,results/session --out results/combined
```

The run folders are not changed; `results/combined/` gets its own `summary.json` and
`report.html`, and each problem and session log there names the folder it came from. The method
section says how many cycles each arm ran, counted over every folder and repeat.

## The learning loop

```
bun bench/learn.ts --engine fake
bun bench/learn.ts --engine claude --model haiku --judge-model sonnet --reviser-model sonnet --rounds 2 --repeats 2 --holdout-repeats 3
```

Each small harness rewrites its own lessons from its run logs. On the `train` world only, it
runs its jobs, a judge (a stronger model) scores each draft and report, and a reviser reads the
worst runs and proposes one change to the lessons. The change is kept only when it is really
better (the rule is in `SPEC-learning.md`). The hand-written harnesses and the learned ones are
then compared on the `holdout` world, twelve other leads the loop never saw, and the classifier
is given twenty oddly worded jobs. The spec is `SPEC-learning.md`.

- The files in `harnesses/` are never changed. Learned versions are written to
  `results/<run-id>/harnesses/` as `<type>.v<n>.json`; `<type>.json` there is the one in use.
- `--types first_touch,follow_up` limits which harnesses learn. `--skip-learning --harness-dir <dir>`
  skips learning and only runs the holdout comparison and the stress test with the harness
  files already in a folder, which is the cheap way to resume a long run.
- With `--engine fake` the judge gives fixed marks and the reviser a fixed lesson.

The run folder gets `learning.jsonl` (one line per harness per round), `learn-runs.jsonl`,
`holdout.jsonl`, `holdout-problems.json`, `classifier-stress.jsonl`, `learning-summary.json`
and `learning-report.html`. To rebuild the report: `bun bench/learn-report.ts results/<run-id>`.

Tests: `bun test` here, and `bun test` in `../ox-ts`. No test calls a model.

## Where results land

`results/<run-id>/` (git-ignored), unless `--out` says otherwise:

| File | What it is |
|---|---|
| `runs.jsonl` | One line per item per arm: harness, solved or not and why, steps, tokens, time |
| `summary.json` | The numbers behind the report |
| `report.html` | The report. One file, opens offline |
| `world-<arm>/` | The simulated world as that arm left it: leads, drafts, outbox, reports |
| `world-<arm>.problems.json` | Rules broken in that arm (an empty list means none) |
| `sessions/<arm>-<item>.jsonl` | The full conversation for each item (for arms N and X, Claude Code's raw result) |

To rebuild the report from an existing run: `bun bench/report.ts results/<run-id>`. To build one
report from several runs: `bun bench/report.ts --from results/a,results/b --out results/combined`.

## What is where

| Path | What it holds |
|---|---|
| `gtm/world.ts`, `gtm/seed.ts`, `gtm/seed-holdout.ts` | The world's files and the starting state of the two worlds |
| `gtm/tools.ts` | The nine outreach tools and the rules about drafting and sending |
| `gtm/mcp-server.ts` | The same nine tools as a local tool server, for arms N and X |
| `gtm/labels.ts` | The six reply labels and what each does to a lead |
| `harnesses/*.json` | The general harness and the four small ones |
| `harnesses-fast/*.json` | Arm F's small harnesses: the data is given, only the write tool is left |
| `bench/prefetch.ts` | What arm F fetches in code before the model starts |
| `gtm/lock.ts` | The per-world lock that keeps parallel jobs from writing files together |
| `../ox-ts/src/claude-session.ts` | The claude-session engine: one claude process per job |
| `bench/items.ts`, `bench/checks.ts` | The thirteen work items and the scripts that check them |
| `bench/classify.ts` | The classifier for arm C |
| `bench/claude-code.ts` | How arms N and X start the `claude` command and read its result |
| `bench/cycle.ts`, `bench/report.ts` | The runner and the report builder |
| `bench/job.ts` | One job through `ox`'s loop, shared by the cycle and the learning loop |
| `bench/judge.ts`, `bench/revise.ts` | The judge, and what the reviser is asked and may change |
| `bench/learn.ts`, `bench/learn-report.ts` | The learning loop with its holdout comparison, and its report |
| `bench/classifier-stress.ts` | Twenty oddly worded jobs for the classifier |
| `bench/fake-engine.ts` | The scripted engine for offline runs |
