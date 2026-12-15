# Small harnesses and a learning loop: overview

_Written 2026-12-09. Describes the code on branch `feat/learning-loop` and the live runs of
2026-12-08. For commands and file-by-file detail, see `README.md` on that branch._

![The harness loop](harness-loop-visual.png)

## What this is

`ox` is a small agent loop: it sends the conversation to a model, runs the tools the model
asks for, and repeats until the model answers. This project tests two ideas on top of it:

1. **Small harnesses.** Give each kind of job its own short prompt, its own short tool list
   and its own step limit, in place of one general prompt with every tool.
2. **A learning loop.** Let each small harness propose edits to itself from its own run logs,
   and keep an edit only when it measurably helps.

The test bed is a simulated email-outreach cycle: 12 invented leads, 6 replies and 13 jobs.
No real inbox is read and no real email can be sent.

## Terms

| Term | Meaning |
|---|---|
| Harness | A JSON file: a prompt, a list of allowed tools, a step limit and a list of lessons. All harnesses run on the same loop code. |
| General harness | One prompt and all 9 outreach tools, used for every job. |
| Small harness | A harness written for one job type. |
| Classifier | One model call with no tools that reads the job text and names a small harness. |
| Lesson | A short instruction, at most 40 words, that the learning loop adds to a small harness. |
| Step | One model call inside the loop. A step may include a tool call. |

## How a job runs

1. **Build jobs.** Code turns the simulated world into 13 jobs: 6 replies to label, 3 first
   emails, 3 follow-ups and 1 hot-lead report.
2. **Route.** The classifier reads the job text and picks a harness. An answer it cannot
   place goes to the general harness.
3. **Loop.** `ox` runs the job with only that harness's prompt and tools. A tool that is not
   in the harness's list is left out of the request and refused if the model names it.
4. **Apply.** Code, not the model, turns a reply label into a change to the lead.
5. **Check.** A script marks the job solved or not and logs tokens, steps and time.

## The harnesses

| Harness | Job | Tools | Step limit | Prompt, characters |
|---|---|---:|---:|---:|
| General outreach | All four job types | 9 | 20 | 1,932 |
| Triage | Label one reply | 0 | 2 | 496 |
| First touch | Draft the first email to a new lead | 4 | 8 | 576 |
| Follow-up | Draft a follow-up to a silent lead | 3 | 6 | 682 |
| Report | Write the hot-lead report | 3 | 8 | 405 |

## The learning loop

It runs once per small harness, on the training leads only.

1. Run the current harness on its training jobs, twice.
2. A stronger model, the **judge**, scores each draft and report.
3. Pick the worst runs: failures first, then the runs that used the most tokens.
4. A second model call, the **reviser**, reads the harness and those runs and returns exactly
   one change: add, replace or remove a lesson.
5. Run the changed harness on the same jobs.
6. **Keep the change only if it is measurably better.** Otherwise discard it. The exact rule
   is in `SPEC-learning.md`.
7. Compare the hand-written and the learned harnesses on a **holdout** world of 12 other
   leads that the loop never saw.

Limits on what learning may change:

- Lessons only. The prompt, the tool list and the step limit stay byte-identical, so learning
  cannot give a harness more access.
- A lesson is at most 40 words and a harness holds at most 8.
- A lesson that names a training lead is rejected without being tried, because it would be
  memorising answers.
- The hand-written files in `harnesses/` are never edited. Learned versions go to the run's
  results folder as `<type>.v<n>.json`.

## What was measured

One live run per setup on 2026-12-08, with Claude Haiku 5.5 on the same 13 jobs.

| Setup | Solved | Total tokens per solved job | Uncached input per solved job | Median steps | Median seconds |
|---|---:|---:|---:|---:|---:|
| A: general harness | 12 / 13 | 7,860 | 3,039 | 2 | 5.1 |
| B: small harness, job type given | 13 / 13 | 4,980 | 3,181 | 2 | 6.6 |
| C: small harness, classifier | 11 / 13 | 6,918 | 4,813 | 2 | 10.1 |
| N: Claude Code loop, lean prompt | 12 / 13 | 9,722 | 2,424 | 2 | 3.6 |
| X: Claude Code as it ships | 13 / 13 | 80,268 | 4,340 | 3 | 4.6 |

What the run showed:

- **Small harnesses used 37% fewer total tokens per solved job** than the general harness
  (4,980 against 7,860) and solved one more job.
- **The largest gain was labelling replies.** A harness with no tools and a short prompt used
  1,141 tokens per solved job against 2,528.
- **The classifier routed 13 of 13 jobs correctly** but used 17.8% of that setup's tokens.

What it did not show:

- **Fewer tool calls.** The median was 2 steps per job in setups A, B and C. The saving came
  from a shorter prompt and fewer tool definitions sent with each step.
- **Lower cost in proportion.** Uncached input was about the same for A and B, because one
  long prompt reused across all jobs is cached better than four short ones. The money saved
  is smaller than 37%.
- **More speed.** Small harnesses were not faster. `ox` starts a new `claude` process for
  each step, and that start-up is about half of each job's time.

Learning loop, first live run (`results/learn-1`, triage harness only, stopped part-way):

- Baseline: 12 of 12 jobs solved at 1,219 tokens per solved job.
- The reviser proposed one lesson about telling an away notice from "not now".
- With the lesson: 12 of 12 solved at 1,269 tokens per solved job.
- The gate discarded the lesson, as designed. No learned harness exists yet, and the holdout
  comparison has not run.

## Limits

- **One run per setup.** Setups differ by one or two solved jobs out of 13, which a second run
  could reverse. The plan calls for three repeats and a fixed rule before any claim: success
  not lower, and tokens per solved job at least 15% lower.
- **One small model.** Haiku only.
- **One author.** The jobs, the checks and the harness prompts were written together.
- **A simulated world.** Twelve tidy leads are easier than a real inbox.
- **Shallow checks.** One draft passed although it claimed a phone call that never happened.

## Files in this folder

| File | What it is |
|---|---|
| `SPEC.md` | The original experiment spec |
| `harness-evaluation.html` | The full report on the 2026-12-08 run |
| `harness-loop-visual.html` | The diagram and headline numbers as a page |
| `harness-loop-visual.png` | The same visual as an image, 2160 pixels wide |
| `OVERVIEW.md` | This file |

The code, the tests and the other specs are on branch `feat/learning-loop`, checked out at
`.claude/worktrees/gtm-harness`.

## Next steps

1. Finish the learning run for all four harnesses and run the holdout comparison.
2. Repeat each setup three times and apply the decision rule.
3. Run on a paid API so that `ox` keeps one connection per job, which removes the start-up cost.
