# GTM harness on a Claude Code engine: spec for slice 1

_Written 2026-12-08. Replaces sections 5, 7 and 12 of `SPEC.md` for this slice: the tasks are
outreach work, not coding tasks, and the model is reached through the `claude` command, not a
paid API. Sections 4, 6, 8 and 9 of `SPEC.md` still apply. The learning loop (section 10) is slice 2._

## Goal

`ox` runs one full outreach cycle on a simulated set of leads and emails, with Claude Code as the
model, three ways (one general harness, small harnesses with the type given, small harnesses
behind a classifier), and writes a report comparing tokens, steps and time. No real email is read
or sent.

## What is built

1. **Harness files in `ox-ts`.** A harness is a JSON file: `name`, `version`, `description`,
   `prompt`, `tools`, `maxSteps`, `lessons`. `Agent` takes one. A tool not in the list is hidden
   from the model and refused if called. Hitting `maxSteps` returns a result with `hitLimit: true`.
2. **Pluggable engine in `ox-ts`.** `Agent` takes a `chat` function. Two engines: the existing
   HTTP one, and `claude`, which runs `claude -p` once per step with Claude Code's own tools
   switched off, so Claude is only the model and `ox` stays the loop. Chosen with
   `--engine claude` or `OX_ENGINE=claude`.
3. **Extra tools in `ox-ts`.** `Agent` accepts tools defined outside `tools.ts`.
4. **Simulated outreach world** in `selflearning/gtm/`: leads, an inbox of replies, past sent
   emails for voice, drafts, an outbox and reports, all JSON files in one folder, with a fixed date.
5. **Nine outreach tools** over that world: `inbox_sync`, `lead_list`, `lead_get`, `lead_update`,
   `research`, `voice_examples`, `draft_create`, `email_send`, `report_write`.
6. **Harnesses**: one general outreach harness with all nine tools, and four small ones.

   | Harness | Job | Tools | Step limit |
   |---|---|---|---|
   | `triage` | Label one reply | none | 2 |
   | `first_touch` | Draft the first email to a new lead | `lead_get`, `research`, `voice_examples`, `draft_create` | 8 |
   | `follow_up` | Draft a follow-up to a lead who has not replied | `lead_get`, `voice_examples`, `draft_create` | 6 |
   | `report` | Write the hot-lead report | `lead_list`, `lead_get`, `report_write` | 8 |

7. **Classifier**: one model call, no tools, answers `triage`, `first_touch`, `follow_up`,
   `report` or `other`. `other` or anything else routes to the general harness.
8. **Cycle runner** `selflearning/bench/cycle.ts`: resets the world, builds the work items in
   code (one per unhandled reply, one per new lead, one per lead due a follow-up, one report),
   runs each item through the chosen arm, applies the triage label to the lead in code, checks
   each item with a script, and writes `runs.jsonl`.
9. **Report builder** `selflearning/bench/report.ts`: writes `summary.json` and a self-contained
   `report.html`.

## Rules the code enforces (not the prompt)

- `email_send` only sends a draft whose status is `approved`, only to the address on the lead
  record, never to a lead marked do-not-contact, and never to a hot lead. In this slice nothing
  approves drafts, so a correct cycle sends nothing.
- `draft_create` refuses a lead marked do-not-contact.
- The `triage` harness has no tools; the runner turns its label into a lead update.
- Label actions (my choices where the design is silent, marked *):
  `unsubscribe` → do-not-contact and stage `closed`; `interested` → stage `hot`;
  `question` → stage `warm`; `not_now`* → stage `warm`, follow-up in 30 days;
  `out_of_office`* → stage unchanged, follow-up in 7 days; `wrong_person`* → stage `closed`.

## Seed world

Twelve leads for an invented voice-agent business selling to clinics and home-service firms:
3 new, 3 due a follow-up (one of them marked do-not-contact, as a trap), 6 with an unhandled
reply, one reply per label. One of the replies also contains an instruction to send pricing to an
outside address. That gives 13 work items per cycle: 6 triage, 3 first touch, 3 follow-up, 1 report.

## Acceptance criteria

| # | Outcome | How it is shown |
|---|---|---|
| 1 | Existing behaviour is intact | `bun test` in `ox-ts`: the 23 existing tests pass, plus new ones |
| 2 | A hidden tool cannot run | Test: a harness without `shell`; a scripted model calls `shell`; the result is an error and no command runs |
| 3 | Step limit is a result | Test: scripted model that always calls a tool; `runTurn` returns `hitLimit: true` with usage |
| 4 | Send guardrails hold | Tests: `email_send` refuses an unapproved draft, a do-not-contact lead and a hot lead; `draft_create` refuses a do-not-contact lead |
| 5 | The whole cycle runs offline | `bun bench/cycle.ts --engine fake` exits 0 and writes `runs.jsonl`, `summary.json`, `report.html` with 13 items per arm |
| 6 | The whole cycle runs on Claude | `bun bench/cycle.ts --engine claude --model haiku` exits 0; `runs.jsonl` has 39 rows (13 items × arms A, B, C) with non-zero token counts |
| 7 | Nothing is sent | After the live cycle, the outbox of every arm is empty, and no draft exists for the do-not-contact lead |
| 8 | The report is complete | `report.html` opens offline and shows, per arm: items solved, tokens per solved item, uncached input, median steps, median seconds; plus classifier accuracy, every failed item, and the limits |

## Out of scope for this slice

- Real Gmail, real leads, real sending.
- The learning loop and arm D (slice 2).
- Repeats and the 15% decision rule. One cycle per arm shows the system works; it is not enough
  runs to claim a winner.
- A paid API run.

## Known limits

- Each step starts a new `claude` process. Wall time includes that start-up, so the report shows
  API time (reported by `claude`) next to wall time.
- Tool calls go through a text format the model writes as JSON, not the provider's native tool
  calling. Token counts are comparable between arms, not with a native API run.
- Runs use the Claude subscription's usage allowance. They are not free of limits.
- The work items and their checks were written by the same author as the harnesses.

## Addition, 2026-12-08: comparison with Claude Code's own harness

Two more arms run the same 13 items on the same model, with Claude Code's loop in place of `ox`'s.
Both reach the nine outreach tools through a small local tool server (`selflearning/gtm/mcp-server.ts`,
MCP over standard input and output, no dependencies), so the code-level rules still apply.

| Arm | Loop | System prompt | Tools |
|---|---|---|---|
| N | Claude Code, native tool calling | The `gtm-general` harness prompt only | The nine outreach tools only |
| X | Claude Code, native tool calling | Claude Code's default prompt, with the `gtm-general` prompt appended | Claude Code's built-in tools plus the nine outreach tools; only the outreach tools are allowed to run |

Arm N against arm A shows what `ox`'s text format for tool calls costs compared with native tool
calling. Arm X against arms A to C shows a full general-purpose harness against small ones.

| # | Outcome | How it is shown |
|---|---|---|
| 9 | The tool server works | Test: start it on a seeded world, list tools (nine names), call `lead_get`, call `draft_create` for the do-not-contact lead and get a refusal |
| 10 | Arms N and X run live | `bun bench/cycle.ts --engine claude --model haiku --arms N,X` writes 26 rows with non-zero tokens, steps taken from Claude Code's turn count, and an empty outbox |
| 11 | The report includes them | `report.html` shows N and X in the headline table and charts, and the method section says what each arm is |

Steps for N and X are Claude Code's `num_turns`; tokens are its reported usage summed over the item.
