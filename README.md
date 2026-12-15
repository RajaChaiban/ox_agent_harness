# ox agent harness

A small agent loop in TypeScript on Bun, with zero dependencies, and an experiment on top of it:
give each kind of job its own **small harness** (short prompt, short tool list, step limit) instead
of one general prompt with every tool, and measure tokens, speed and quality.

The test bed is a simulated email-outreach cycle: 12 invented leads, 6 replies, 13 jobs per cycle
(label replies, draft first emails, draft follow-ups, write a hot-lead report). No real inbox is
read and no real email can be sent; send rules are enforced in code, not in the prompt.

## Folders

| Folder | What it holds |
|---|---|
| `ox-ts/` | The loop: harness files, pluggable model engines, tools, append-only session log. See `ox-ts/README.md`. |
| `selflearning/` | The outreach world, its 9 tools, the harnesses, the benchmark runner, the learning loop and the specs. See `selflearning/README.md` and `selflearning/OVERVIEW.md`. |
| `selflearning/results.html` | The write-up of the measured runs, as a page. |

## Results so far (Haiku, 3 cycles of 13 jobs per setup)

| Setup | Solved | Tokens per solved job | Median seconds per job | Seconds per cycle |
|---|---|---|---|---|
| Small harnesses, one model process per step | 37/39 | 5,344 | 7.9 | 123 |
| General-purpose agent loop, lean setup | 37/39 | 9,463 | 4.5 | 64 |
| **Fast small harnesses** (one process per job, data loaded by code first) | **39/39** | **3,255** | **3.6** | **48** |

Three cycles per setup is a small sample on one model and one simulated world.

## Run

Needs [Bun](https://bun.sh) 1.3 or later.

```
cd ox-ts && bun test
cd selflearning && bun test
cd selflearning && bun bench/cycle.ts --engine fake --arms F
```

`--engine fake` needs no model and no network. Live engines are described in `selflearning/README.md`.

## Status

- Built and tested: harness files, the outreach world and tools, the benchmark, the fast engine,
  parallel jobs, and the self-learning loop (offline).
- Not yet done: a full live run of the self-learning loop, real email, and a paid-API run.
