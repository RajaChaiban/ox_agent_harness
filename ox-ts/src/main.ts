#!/usr/bin/env bun
// ox: a small, model-agnostic coding agent for the terminal.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "./agent";
import { claudeChat } from "./claude-engine";
import { claudeSession } from "./claude-session";
import { loadConfig, oxDir, parseEngine, parseMode, type Config } from "./config";
import { loadHarness, type Harness } from "./harness";
import type { ChatFn } from "./llm";
import { EventLog, formatStats, latestSessionPath, newSessionPath, readEvents, summarize, toMessages } from "./events";

const VERSION = "0.1.0";

const HELP = `ox - a small, model-agnostic coding agent

USAGE
  ox                      start an interactive session in this folder
  ox -c                   continue the last session for this folder
  ox ask "<request>"      run one request and print the answer
  ox ask --json "..."     the same, as JSON for scripts
  ox learn "<topic>"      write an HTML lesson to lessons/<topic>.html
  ox status [--json]      show settings without contacting a model
  ox stats                tokens, cache hits and time for the last session here
  ox help | --version

OPTIONS
  --model <id>            model to use
  --mode <m>              ask | auto | full-access   (default auto)
  --base-url <url>        any OpenAI-compatible endpoint
  --harness <file>        JSON file with the prompt, tools and step limit to use
  --engine <name>         http | claude | claude-session
                          (claude runs the claude command as the model, once per step;
                          claude-session keeps one claude process open for the whole turn)

SETTINGS (environment, or ~/.ox/settings.json with the lowercase names)
  OX_API_KEY              also read: AI_GATEWAY_API_KEY, OPENAI_API_KEY
  OX_BASE_URL             default https://ai-gateway.vercel.sh/v1
  OX_MODEL                default deepseek/deepseek-v4-flash
  OX_MODE
  OX_ENGINE               default http

IN A SESSION
  /model <id>   /mode <m>   /status   /stats   /clear   /help   /exit`;

const COMMANDS = ["ask", "learn", "status", "stats", "help"];

interface Args {
  command: string;
  prompt: string;
  json: boolean;
  resume: boolean;
  model?: string;
  mode?: string;
  baseUrl?: string;
  harness?: string;
  engine?: string;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { command: "", prompt: "", json: false, resume: false };
  const words: string[] = [];
  const value = (flag: string, i: number) => {
    if (i >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "-c" || a === "--continue") args.resume = true;
    else if (a === "-h" || a === "--help") args.command = "help";
    else if (a === "-V" || a === "--version") args.command = "version";
    else if (a === "--model") args.model = value(a, ++i);
    else if (a === "--mode") args.mode = value(a, ++i);
    else if (a === "--base-url") args.baseUrl = value(a, ++i);
    else if (a === "--harness") args.harness = value(a, ++i);
    else if (a === "--engine") args.engine = value(a, ++i);
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else words.push(a);
  }
  if (!args.command && words.length) {
    if (!COMMANDS.includes(words[0])) throw new Error(`unknown command '${words[0]}'. Try: ox help`);
    args.command = words.shift()!;
  }
  args.prompt = words.join(" ").trim();
  return args;
}

export function slugify(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "lesson";
}

/** The fixed request behind `ox learn`. Personal preferences come from ~/.ox/learner.md. */
export function lessonPrompt(topic: string, preferences: string): string {
  const path = `lessons/${slugify(topic)}.html`;
  return [
    `Create one self-contained HTML file at ${path} that teaches me: ${topic}`,
    "Requirements:",
    "- Plain language for a motivated beginner. Define each term the first time it appears.",
    "- Open with a three-sentence summary, then build up from the simplest idea.",
    "- Include at least two diagrams drawn with inline SVG or CSS, and two worked examples.",
    "- End with a five-question quiz whose answers are revealed on click.",
    "- No external scripts, fonts or images. Readable in light and dark themes and on a phone.",
    preferences ? `My preferences:\n${preferences}` : "",
    "Write the file with write_file in a single call, then reply with one line giving its path.",
  ]
    .filter(Boolean)
    .join("\n");
}

function printStatus(cfg: Config, cwd: string, asJson: boolean): void {
  const saved = latestSessionPath(cwd);
  if (asJson) {
    console.log(
      JSON.stringify({
        version: VERSION,
        workspace: cwd,
        base_url: cfg.baseUrl,
        model: cfg.model,
        mode: cfg.mode,
        engine: cfg.engine ?? "http",
        api_key: cfg.keySource,
        saved_session: Boolean(saved),
      }),
    );
    return;
  }
  console.log(`ox ${VERSION}`);
  console.log(`workspace      ${cwd}`);
  console.log(`endpoint       ${cfg.baseUrl}`);
  console.log(`model          ${cfg.model}`);
  console.log(`mode           ${cfg.mode}`);
  console.log(`engine         ${cfg.engine ?? "http"}`);
  console.log(`api key        ${cfg.keySource}`);
  console.log(`saved session  ${saved ? "yes (ox -c)" : "no"}`);
}

function printStats(cwd: string): void {
  const path = latestSessionPath(cwd);
  if (!path) {
    console.log("no saved session for this folder");
    return;
  }
  const stats = summarize(readEvents(path));
  console.log(`${stats.turns} turn(s) · ${formatStats(stats)}`);
  console.log(path);
}

async function readAllStdin(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

async function runOnce(agent: Agent, prompt: string, asJson: boolean): Promise<number> {
  try {
    const result = await agent.runTurn(prompt);
    // Running out of steps is a failed request for a script, but the numbers are still reported.
    const code = result.hitLimit ? 1 : 0;
    const limitNote = `stopped after ${result.steps} steps without a final answer`;
    if (asJson) {
      console.log(
        JSON.stringify({
          final_output: result.text,
          exit_code: code,
          ...(result.hitLimit ? { error: limitNote } : {}),
          hit_limit: result.hitLimit,
          model: agent.cfg.model,
          steps: result.steps,
          usage: result.usage,
          ms: Math.round(result.ms),
          api_ms: Math.round(result.apiMs),
          tool_calls: agent.toolLog,
        }),
      );
    } else {
      if (result.hitLimit) process.stderr.write(`ox: ${limitNote}\n`);
      process.stderr.write(`  ${formatStats(result)}\n`);
    }
    return code;
  } catch (err) {
    const message = (err as Error).message;
    if (asJson) {
      console.log(
        JSON.stringify({ final_output: "", exit_code: 1, error: message, model: agent.cfg.model, tool_calls: agent.toolLog }),
      );
    } else {
      process.stderr.write(`ox: ${message}\n`);
    }
    return 1;
  }
}

/** The chat function for the configured engine; undefined means the built-in HTTP client. */
function engineChat(cfg: Config): (ChatFn & { close?: () => void }) | undefined {
  if (cfg.engine === "claude-session") return claudeSession();
  return cfg.engine === "claude" ? claudeChat : undefined;
}

async function repl(cfg: Config, cwd: string, resume: boolean, harness?: Harness): Promise<number> {
  const lines = console[Symbol.asyncIterator]();
  const readLine = async (question: string): Promise<string | null> => {
    process.stdout.write(question);
    const next = await lines.next();
    return next.done ? null : String(next.value);
  };

  // One engine for the whole session: with claude-session it holds the open process, closed on the way out.
  const engine = engineChat(cfg);
  const start = (path: string, history: Record<string, unknown>[] = []) =>
    new Agent({ cfg, cwd, log: new EventLog(path), show: true, ask: readLine, history, harness, chat: engine });

  let sessionPath = newSessionPath(cwd);
  let agent = start(sessionPath);
  if (resume) {
    const saved = latestSessionPath(cwd);
    if (saved) {
      sessionPath = saved;
      agent = start(saved, toMessages(readEvents(saved)));
    } else {
      process.stderr.write("ox: no saved session for this folder, starting fresh\n");
    }
  }

  console.log(`ox ${VERSION} · ${cfg.model} · mode ${cfg.mode} · /help for commands`);
  for (;;) {
    const line = (await readLine("\n> "))?.trim();
    if (line === undefined) break; // end of input
    if (!line) continue;

    if (line.startsWith("/")) {
      const [name, ...rest] = line.slice(1).split(" ");
      const value = rest.join(" ").trim();
      if (name === "exit" || name === "quit") break;
      else if (name === "help") console.log(HELP);
      else if (name === "status") printStatus(cfg, cwd, false);
      else if (name === "stats") console.log(formatStats(summarize(readEvents(sessionPath))));
      else if (name === "clear") {
        sessionPath = newSessionPath(cwd);
        agent = start(sessionPath);
        console.log("conversation cleared");
      } else if (name === "model" && value) {
        cfg.model = value;
        console.log(`model set to ${value}`);
      } else if (name === "mode") {
        const mode = parseMode(value);
        if (mode) {
          cfg.mode = mode;
          console.log(`mode set to ${mode}`);
        } else console.log("use: /mode ask | auto | full-access");
      } else console.log("unknown command. /help lists them");
      continue;
    }

    try {
      const result = await agent.runTurn(line);
      if (result.hitLimit) process.stderr.write(`ox: stopped after ${result.steps} steps without a final answer\n`);
      process.stderr.write(`  ${formatStats(result)}\n`);
    } catch (err) {
      process.stderr.write(`ox: ${(err as Error).message}\n`);
    }
  }
  engine?.close?.();
  return 0;
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ox: ${(err as Error).message}\n`);
    return 2;
  }
  if (args.command === "help") {
    console.log(HELP);
    return 0;
  }
  if (args.command === "version") {
    console.log(`ox ${VERSION}`);
    return 0;
  }

  const cfg = loadConfig();
  if (args.model) cfg.model = args.model;
  if (args.baseUrl) cfg.baseUrl = args.baseUrl.replace(/\/+$/, "");
  if (args.mode) {
    const mode = parseMode(args.mode);
    if (!mode) {
      process.stderr.write("ox: --mode must be ask, auto or full-access\n");
      return 2;
    }
    cfg.mode = mode;
  }
  if (args.engine) {
    const engine = parseEngine(args.engine);
    if (!engine) {
      process.stderr.write("ox: --engine must be http or claude (or claude-session)\n");
      return 2;
    }
    cfg.engine = engine;
  }
  let harness: Harness | undefined;
  if (args.harness) {
    try {
      harness = loadHarness(args.harness);
    } catch (err) {
      process.stderr.write(`ox: ${(err as Error).message}\n`);
      return 2;
    }
  }
  const cwd = process.cwd();

  if (args.command === "status") {
    printStatus(cfg, cwd, args.json);
    return 0;
  }
  if (args.command === "stats") {
    printStats(cwd);
    return 0;
  }
  if (args.command === "") return repl(cfg, cwd, args.resume, harness);

  // One-shot commands: ask and learn. Nobody is there to approve actions.
  let prompt = args.prompt;
  if (!prompt && args.command === "ask" && !process.stdin.isTTY) prompt = (await readAllStdin()).trim();
  if (!prompt) {
    process.stderr.write(`ox: ${args.command} needs text, e.g. ox ${args.command} "how HTTP works"\n`);
    return 2;
  }
  if (args.command === "learn") {
    const prefs = join(oxDir(), "learner.md");
    prompt = lessonPrompt(prompt, existsSync(prefs) ? readFileSync(prefs, "utf8").trim() : "");
  }

  let history: Record<string, unknown>[] = [];
  let sessionPath = newSessionPath(cwd);
  if (args.resume) {
    const saved = latestSessionPath(cwd);
    if (saved) {
      sessionPath = saved;
      history = toMessages(readEvents(saved));
    }
  }
  const engine = engineChat(cfg);
  const agent = new Agent({ cfg, cwd, log: new EventLog(sessionPath), show: !args.json, history, harness, chat: engine });
  try {
    return await runOnce(agent, prompt, args.json);
  } finally {
    engine?.close?.();
  }
}

if (import.meta.main) {
  process.exit(await main());
}
