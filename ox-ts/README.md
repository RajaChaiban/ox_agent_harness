# ox

A small, model-agnostic coding agent for the terminal, written in TypeScript and run
with Bun. No dependencies to install.

## Run

```
bun C:\Users\rajac\OneDrive\desktop\python\raja_per\ox-ts\src\main.ts help
```

Run it from the folder you want it to work in.

## Connect a model

Create `C:\Users\rajac\.ox\settings.json`:

```json
{
  "api_key": "your-ai-gateway-key",
  "model": "deepseek/deepseek-v4-flash"
}
```

The endpoint defaults to Vercel AI Gateway (`https://ai-gateway.vercel.sh/v1`). Any
OpenAI-compatible endpoint works through `base_url`, for example Ollama at
`http://localhost:11434/v1` (no key needed). `ox status` shows what is in effect
without printing the key.

## Commands

```
ox                       interactive session
ox -c                    continue the last session for this folder
ox ask "fix the failing test"
ox ask --json "list stale docs"
ox learn "how HTTP works"     writes lessons/how-http-works.html
ox stats                 steps, tokens, cache hit rate and time for the last session
ox status
ox ask --harness triage.json "..."     use a harness file: prompt, tools and step limit
ox ask --engine claude --model haiku "..."   use the claude command as the model
```

A harness file is JSON with `name`, `version`, `description`, `prompt`, `tools`,
`maxSteps` and `lessons`. Tools it does not list are hidden from the model and refused
if called. When the step limit is reached, `ask --json` reports `hit_limit: true` and
exits 1.

`--engine` (or `OX_ENGINE`, or `engine` in the settings file) picks how the model is
reached: `http` (the default) for any OpenAI-compatible endpoint, or `claude` to run
the `claude` command once per step with its own tools switched off. `ox` stays the loop.

Put how you like to learn in `C:\Users\rajac\.ox\learner.md`; `ox learn` adds it to
every lesson request.

## How it keeps cost down

- **Stable prompt prefix.** The system prompt and tool definitions never change within
  a session, and messages are only appended, so provider prompt caching can hit.
- **Append-only session log.** Each session is a `.jsonl` file under `~/.ox/sessions`.
  The conversation is rebuilt from it on resume.
- **Fewer round-trips.** The model is asked to batch independent tool calls, and
  read-only calls in one step run together.
- **Output offloading.** Tool output over 12,000 characters is saved under
  `~/.ox/outputs`; the model sees the start, the end and the file path.
- **Measurement.** Every turn prints steps, tokens in and out, cache hit rate and time.

## Permission modes

| Mode | Behaviour |
|---|---|
| `auto` (default) | Reads, edits inside the project and routine commands (`git status`, `bun test`, ...) run. Anything else asks you first. |
| `ask` | Every write and every shell command asks you first. |
| `full-access` | Nothing asks. |

`ox ask` and `ox learn` have nobody to ask, so anything that would need approval is
denied. Use `--mode full-access` for unattended runs, inside a sandbox.

## Limits

No subagents, MCP, skills, web search or context compaction. No OS-level sandbox.
Path checks do not follow symlinks. No explicit cache markers are sent, so caching
relies on providers that cache automatically.

## Tests

```
bun test
```
