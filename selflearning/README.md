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

To rebuild the report from an existing run: `bun bench/report.ts results/<run-id>`.

## What is where

| Path | What it holds |
|---|---|
| `gtm/world.ts`, `gtm/seed.ts` | The world's files and its starting state |
| `gtm/tools.ts` | The nine outreach tools and the rules about drafting and sending |
| `gtm/mcp-server.ts` | The same nine tools as a local tool server, for arms N and X |
| `gtm/labels.ts` | The six reply labels and what each does to a lead |
| `harnesses/*.json` | The general harness and the four small ones |
| `bench/items.ts`, `bench/checks.ts` | The thirteen work items and the scripts that check them |
| `bench/classify.ts` | The classifier for arm C |
| `bench/claude-code.ts` | How arms N and X start the `claude` command and read its result |
| `bench/cycle.ts`, `bench/report.ts` | The runner and the report builder |
| `bench/fake-engine.ts` | The scripted engine for offline runs |
