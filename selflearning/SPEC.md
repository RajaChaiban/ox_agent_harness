# Small harnesses, a classifier, and a learning loop: experiment spec

_Written 2026-12-07. Status: draft for review. Nothing in this spec is built yet._

## 1. The question

Does sending each task to a small, task-specific harness use fewer tokens and finish faster than
one general harness, without solving fewer tasks? And does a loop that rewrites those small
harnesses from their own run logs improve them further?

The experiment produces numbers for three claims, each of which can come out true or false:

| # | Claim | Compared arms |
|---|---|---|
| 1 | A small harness beats the general one when the task type is known | B vs A |
| 2 | The gain survives a real classifier, including its cost and its mistakes | C vs A |
| 3 | A learning loop improves a small harness on tasks it has not seen | D vs C |

## 2. Terms

- **Harness**: a system prompt, a list of allowed tools, and a step limit. All harnesses share
  the same loop code in `ox-ts/src/agent.ts`.
- **General harness**: `ox` as it is today (6 tools, 50-step limit, the existing prompt).
- **Small harness**: a harness written for one task type.
- **Classifier**: one model call with no tools that reads the task and returns one label.
- **Lesson**: a short instruction the learning loop adds to a small harness's prompt.

## 3. Out of scope

- The outreach (GTM) agent. This experiment uses coding tasks because they can be checked by a script.
- Code Mode and sandboxes.
- Public benchmarks such as SWE-bench. They cost too much to run and need Linux containers.
- More than three task types.
- Changing model weights. "Learning" here means editing a prompt file.

## 4. Changes to `ox-ts`

The loop stays as it is. Four small changes make the harness a setting instead of a constant.

1. **Harness file.** A JSON file with this shape:

   ```json
   {
     "name": "lookup",
     "version": 0,
     "description": "Answer a question about existing code without changing anything.",
     "prompt": "You answer questions about a code project. ...",
     "tools": ["read_file", "list_files", "search"],
     "maxSteps": 12,
     "lessons": []
   }
   ```

   The system prompt sent to the model is `prompt`, then the lessons as a numbered list, then the
   workspace line. It is built once per run and never changes during the run, so the provider's
   prompt cache stays valid.

2. **`Agent` takes a harness.** `BASE_PROMPT`, `TOOL_SPECS` and `MAX_STEPS` become the defaults
   of the general harness. A tool that is not in the harness's list is left out of the request
   and is also refused in `runOne`, so a model that names a hidden tool gets an error, not a result.

3. **Step limit is a result, not a crash.** When the limit is hit, `runTurn` returns a result
   marked `hitLimit: true` with the usage so far. Today it throws and the numbers are lost.

4. **`ox ask --json --harness <file>`.** The JSON output must contain: final text, steps, input
   tokens, output tokens, cached tokens, milliseconds, `hitLimit`, and the tool log. Add a
   `temperature` setting to `config.ts` and send it in `llm.ts`; the experiment uses `0`.

Each change gets unit tests in `ox-ts/test/` against the existing fake model server.

## 5. Task types and small harnesses

| Type | What the task asks | Tools | Step limit | How a run is checked |
|---|---|---|---|---|
| `lookup` | A question about existing code | `read_file`, `list_files`, `search` | 12 | The answer contains the expected text, and no file changed |
| `fix` | Make a failing test pass | `read_file`, `search`, `edit_file`, `shell` | 20 | `bun test` exits 0 and the test files are unchanged |
| `create` | Write a new small file to a description | `read_file`, `list_files`, `write_file`, `shell` | 15 | A check script supplied with the task exits 0 |

Version 0 of each small harness is written by hand: three to five sentences on how to do that
one job, and nothing else. The step limits above are starting values; set them to about twice the
steps the general harness needs on the pilot tasks (section 11, stage 2).

## 6. Classifier

- One call to the same model, no tools, temperature 0.
- The prompt is fixed: the `name` and `description` of each small harness, then the task text.
  The model answers with one word: `lookup`, `fix`, `create` or `other`.
- `other`, or any answer that is not one of the four words, routes to the general harness.
- The classifier never sees file contents or tool output, only the task text.
- Its tokens and its time are added to the run's totals. Its label is saved next to the true type.

## 7. Task set

- 36 tasks, 12 per type. For each type, 8 are **training** tasks and 4 are **holdout** tasks.
  The split is fixed in the task file before any run and never changes.
- Each task is a folder:

  ```
  tasks/fix/fix-03/
    task.json     { "id", "type", "split", "prompt", "check" }
    fixture/      a small project, 3 to 15 files
    check.ts      optional script; exit 0 means solved
  ```

- The prompt is written the way a person would ask, and does not name the task type.
- Fixtures are small TypeScript projects written for this experiment. Tasks within a type differ
  in difficulty: 4 easy, 5 medium, 3 hard.
- Every task must be solved at least once by the general harness during the pilot. A task no
  harness can solve is rewritten or removed.

## 8. Arms

| Arm | Routing | Harness used |
|---|---|---|
| A | none | General |
| B | the true type from `task.json` | Small, version 0 |
| C | classifier | Small, version 0 (general if `other`) |
| D | classifier | Small, learned version (general if `other`) |

Arm B cannot exist in real use. It shows the best the small harnesses can do, which separates
"the small harness is weak" from "the classifier sent the task to the wrong place".

## 9. Run protocol

- Each run copies the task's `fixture/` to a new temporary folder, starts a new session, runs
  `ox ask --json` in `full-access` mode inside that folder, then runs the check.
- Arms A, B and C run on all 36 tasks, 3 repeats each: 324 runs.
- Arm D runs on the 12 holdout tasks, 3 repeats: 36 runs. It is compared with arm C on the same
  12 tasks.
- Runs are interleaved (task 1 on A, B, C, then task 2, and so on) so that a slow period at the
  provider affects all arms equally.
- A run that takes more than 5 minutes is stopped and counted as failed.
- Each run writes one line to `results/<run-id>/runs.jsonl`:
  task id, type, split, arm, repeat, harness name and version, classifier label, solved,
  `hitLimit`, steps, input tokens, output tokens, cached tokens, classifier tokens, milliseconds,
  model id, timestamp.
- The session log of every run is kept so failures can be read afterwards.

### Metrics

| Metric | Definition |
|---|---|
| Success rate | Solved runs / all runs |
| Tokens per solved task | (input + output tokens of all runs, solved or not) / solved runs |
| Uncached input per solved task | (input − cached) of all runs / solved runs |
| Steps per task | Median steps |
| Seconds per task | Median and 90th percentile of wall time |
| Cost per solved task | Tokens priced with the model's list prices on the run date, entered by hand in `bench/prices.json` |
| Classifier accuracy | Runs where the label equals the true type / all classified runs |

Tokens and steps are the main results because they repeat closely from run to run. Seconds
depend on provider load and are reported as supporting numbers.

### Decision rule, fixed before any run

An arm **beats** another arm when its success rate is not lower and its tokens per solved task
are at least 15% lower. A smaller difference is reported as "no clear difference".

## 10. Learning loop

Runs once per task type, on that type's 8 training tasks only.

1. Run the current harness version on the 8 training tasks, 2 repeats (16 runs). Record success
   rate and tokens per solved task.
2. Pick the 4 worst runs: failures first, then the runs with the most tokens.
3. Shorten each of those session logs to: the task, each tool call with its first 300 characters
   of output, the final answer, and the check result.
4. One model call, the **reviser**, gets the harness file and the 4 shortened logs. It returns
   exactly one change: add a lesson, replace a lesson, or remove a lesson.
5. Save the changed harness as a candidate and repeat step 1 with it.
6. **Accept** the candidate if success rate rose, or if success rate is equal and tokens per
   solved task fell by 10% or more. Otherwise discard it.
7. Stop after 3 rounds. Save every accepted version as `harnesses/<type>.v<n>.json`.

Limits on what the reviser may change:

- Lessons only. It cannot change the tool list, the step limit or the base prompt, so learning
  can never give a harness more access.
- A lesson is at most 40 words. A harness holds at most 8 lessons.
- A lesson may not name a file, function or value from a training task. Such a lesson is
  rejected by a text check against the training fixtures, because it would be memorising answers.

Every round appends to `results/<run-id>/learning.jsonl`: the type, round, the proposed change,
both scores, and accepted or discarded.

The loop's own runs and reviser calls are counted and reported as the **cost of learning**, with
the number of tasks arm D must run before the saving pays that cost back.

## 11. Build order and stop points

| Stage | Work | Stop point |
|---|---|---|
| 0 | API key in `~/.ox/settings.json`. One live `ox ask` run that solves a trivial task. | None of the rest can run without this. |
| 1 | Section 4 changes to `ox-ts`, with tests. | `bun test` passes. |
| 2 | Pilot: 6 tasks (2 per type), the runner, arms A and B, 2 repeats. | If arm B does not use fewer tokens than arm A at equal success, stop and write up that result. The classifier cannot fix a small harness that does not help. |
| 3 | All 36 tasks, the classifier, arms A, B and C. | Claims 1 and 2 are answered. |
| 4 | Learning loop, arm D. | Claim 3 is answered. |
| 5 | Report. | |

## 12. What to use

| Need | Choice | Reason |
|---|---|---|
| Runtime and unit tests | Bun and `bun test` | Already used by `ox-ts`; no new dependency |
| Model access | Vercel AI Gateway | Already the default in `config.ts` |
| Model | `deepseek/deepseek-v4-flash` | Already the default in `config.ts`; confirm it still exists and note its price on the run date |
| Second model | One other cheap model, arms A and B on the holdout tasks only | Shows whether the result is specific to one model |
| Loop tests without spending | The fake model server in `ox-ts/test/ox.test.ts` | Checks the runner, classifier routing and learning loop logic for free |
| Spend limit | A budget cap set in the gateway dashboard before stage 2 | About 600 live runs in total |

Run count: 324 (A, B, C) + 36 (D) + up to 144 (learning: 3 types × 3 rounds × 16 runs) + 48
(first learning baseline) + the pilot.

## 13. Folder layout

```
selflearning/
  SPEC.md
  harnesses/      general.json, lookup.v0.json, fix.v0.json, create.v0.json, learned versions
  tasks/          lookup/, fix/, create/   (12 task folders each)
  bench/
    run.ts        runs one arm over a task list, writes runs.jsonl
    classify.ts   the classifier call
    learn.ts      the learning loop
    report.ts     builds the report from a results folder
    prices.json   model prices, entered by hand with the date
  results/<run-id>/
    runs.jsonl  learning.jsonl  sessions/  summary.json  report.html
```

`bench/` imports `Agent` from `ox-ts/src` directly; it does not start a new process per run.

## 14. The report

`bun bench/report.ts results/<run-id>` writes one self-contained `report.html` and a
`summary.json` holding every number shown. Sections, in order:

1. **Result in three sentences**: one per claim, each "yes", "no" or "no clear difference", with the two numbers behind it.
2. **Headline table**: one row per arm with success rate, tokens per solved task, uncached input per solved task, median steps, median seconds, cost per solved task.
3. **By task type**: the same table split into `lookup`, `fix`, `create`.
4. **Charts**: tokens per solved task by arm; median seconds by arm; success rate by arm.
5. **Classifier**: accuracy, a table of true type against given label, its share of total tokens and time, and what happened to misrouted tasks.
6. **Learning**: score per round per type on training tasks, each lesson that was accepted or discarded, arm D against arm C on holdout, the cost of learning and the number of tasks to pay it back.
7. **Failures**: every failed run with task, arm, reason (wrong answer, step limit, timeout, missing tool) and a link to its session log.
8. **Method**: model id, dates, run counts, the decision rule, the task split.
9. **Limits**: the list in section 15, with the measured spread between repeats.
10. **Numbers safe to quote**: three to five sentences, each built from `summary.json`, each naming the model, the task count and the date. The LinkedIn post uses these and nothing else.

## 15. Known limits of the result

- 36 tasks written by the same person who wrote the harnesses. The result describes these tasks.
- One model, with a second one checked on 12 tasks.
- The general harness has only 6 tools, so most of any gain will come from the prompt and the
  step limit, not from hiding tools.
- Holdout has 4 tasks per type. A claim-3 difference of one task is within run-to-run spread.
- Seconds depend on the provider and on this machine's network.

## 16. Done when

- `bun test` passes in `ox-ts` with the section 4 changes.
- `results/<run-id>/runs.jsonl` holds every planned run, with none missing or duplicated.
- `report.html` opens offline and every number in it matches `summary.json`.
- Each of the three claims has a stated answer under the section 9 decision rule.
