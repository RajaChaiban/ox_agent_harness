// The agent loop. A step is one model request plus the tools it asks for.
// A turn is as many steps as it takes until the model answers without calling a tool.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { oxDir, type Config } from "./config";
import type { EventLog } from "./events";
import { GENERAL_HARNESS, harnessPrompt, type Harness } from "./harness";
import { addUsage, chat, zeroUsage, type ChatFn, type ToolCall, type Usage } from "./llm";
import { needsApproval } from "./perm";
import { TOOL_SPECS, riskOf, runTool, type ExtraTool, type ToolResult } from "./tools";

/** Tool output longer than this is saved to a file; the model gets the two ends and the path. */
const OFFLOAD_CHARS = 12_000;
const HEAD_CHARS = 4_000;
const TAIL_CHARS = 2_000;

/** The prompt ox uses when no harness is given. Kept for callers that only know the folder. */
export function systemPrompt(cwd: string): string {
  return harnessPrompt(GENERAL_HARNESS, cwd);
}

export interface TurnResult {
  text: string;
  steps: number;
  usage: Usage;
  ms: number;
  /** Time the provider reported for its requests; 0 when the engine does not say. */
  apiMs: number;
  /** True when the harness's step limit ended the turn before the model gave a final answer. */
  hitLimit: boolean;
}

export interface AgentOptions {
  cfg: Config;
  cwd: string;
  log: EventLog;
  /** Print the reply and tool activity as they happen. */
  show: boolean;
  /** Ask the person at the keyboard. Absent when nobody can answer. */
  ask?: (question: string) => Promise<string | null>;
  /** Earlier conversation to continue, from a saved session. */
  history?: Record<string, unknown>[];
  /** Prompt, tools and step limit. Defaults to the general coding harness. */
  harness?: Harness;
  /** The model engine. Defaults to the HTTP client. */
  chat?: ChatFn;
  /** Tools defined outside tools.ts. Only those the harness names are offered. */
  extraTools?: Record<string, ExtraTool>;
}

const specName = (spec: unknown): string => (spec as { function: { name: string } }).function.name;

export class Agent {
  readonly messages: Record<string, unknown>[];
  /** One entry per tool call, for `ask --json`. */
  readonly toolLog: { name: string; arguments: string; ok: boolean }[] = [];
  private always = new Set<string>();
  private offloaded = 0;
  private harness: Harness;
  private chat: ChatFn;
  /** Tool definitions sent on every request. Built once so the prompt cache can hit. */
  private specs: unknown[];
  private allowed: Set<string>;
  private extra: Record<string, ExtraTool>;

  constructor(private opts: AgentOptions) {
    this.harness = opts.harness ?? GENERAL_HARNESS;
    this.chat = opts.chat ?? chat;
    this.allowed = new Set(this.harness.tools);
    const builtIn = TOOL_SPECS.filter((spec) => this.allowed.has(specName(spec)));
    const builtInNames = new Set(TOOL_SPECS.map(specName));
    // Built-in names win; an extra tool is used only for a name tools.ts does not have.
    this.extra = {};
    const extraSpecs: unknown[] = [];
    for (const name of this.harness.tools) {
      if (builtInNames.has(name) || name in this.extra) continue;
      const tool = opts.extraTools?.[name];
      if (!tool) throw new Error(`harness '${this.harness.name}' names a tool that does not exist: ${name}`);
      this.extra[name] = tool;
      extraSpecs.push(tool.spec);
    }
    this.specs = [...builtIn, ...extraSpecs];
    this.messages = [{ role: "system", content: harnessPrompt(this.harness, opts.cwd) }, ...(opts.history ?? [])];
  }

  get cfg(): Config {
    return this.opts.cfg;
  }

  /** Append a message to the conversation and to the session log. */
  private record(message: Record<string, unknown>): void {
    this.messages.push(message);
    this.opts.log.append({ type: "message", message });
  }

  /** Run one user request to completion. */
  async runTurn(prompt: string): Promise<TurnResult> {
    const started = performance.now();
    const usage = zeroUsage();
    let apiMs = 0;
    let lastText = "";
    const maxSteps = this.harness.maxSteps;
    this.record({ role: "user", content: prompt });

    for (let steps = 1; steps <= maxSteps; steps++) {
      const stepStarted = performance.now();
      let printed = false;
      const reply = await this.chat(this.cfg, this.messages, this.specs, (text) => {
        if (!this.opts.show) return;
        process.stdout.write(text);
        printed = true;
      });
      if (printed) process.stdout.write("\n");
      addUsage(usage, reply.usage);
      apiMs += reply.apiMs ?? 0;
      lastText = reply.text;

      const message: Record<string, unknown> = { role: "assistant", content: reply.text };
      if (reply.calls.length) {
        message.tool_calls = reply.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.arguments },
        }));
      }
      this.record(message);

      if (reply.calls.length === 0) {
        this.opts.log.append({ type: "step", usage: reply.usage, ms: performance.now() - stepStarted });
        const result = { text: reply.text, steps, usage, ms: performance.now() - started, apiMs, hitLimit: false };
        this.opts.log.append({ type: "turn_end", steps, usage, ms: result.ms, apiMs, hitLimit: false });
        return result;
      }

      const results = await this.runCalls(reply.calls);
      reply.calls.forEach((call, i) => {
        this.toolLog.push({ name: call.name, arguments: call.arguments, ok: results[i].ok });
        this.record({ role: "tool", tool_call_id: call.id, content: results[i].output });
      });
      this.opts.log.append({ type: "step", usage: reply.usage, ms: performance.now() - stepStarted });
    }
    // The limit is a result, not an error: the caller still gets the usage and can count the miss.
    const result = { text: lastText, steps: maxSteps, usage, ms: performance.now() - started, apiMs, hitLimit: true };
    this.opts.log.append({ type: "turn_end", steps: maxSteps, usage, ms: result.ms, apiMs, hitLimit: true });
    return result;
  }

  /** Read-only calls in one step run together; anything that changes state runs in order. */
  private async runCalls(calls: ToolCall[]): Promise<ToolResult[]> {
    const parsed = calls.map((call) => this.parse(call));
    const allReads = parsed.every((p) => p.args && this.isRead(p.call.name, p.args));
    if (allReads) return Promise.all(parsed.map((p) => this.runOne(p.call, p.args, p.error)));
    const results: ToolResult[] = [];
    for (const p of parsed) results.push(await this.runOne(p.call, p.args, p.error));
    return results;
  }

  private isRead(name: string, args: Record<string, unknown>): boolean {
    if (!this.allowed.has(name)) return false;
    const extra = this.extra[name];
    return extra ? extra.risk === "read" : riskOf(name, args, this.opts.cwd).kind === "read";
  }

  private parse(call: ToolCall): { call: ToolCall; args?: Record<string, unknown>; error?: string } {
    if (!call.arguments.trim()) return { call, args: {} };
    try {
      const args = JSON.parse(call.arguments);
      if (args && typeof args === "object" && !Array.isArray(args)) return { call, args };
      return { call, error: "arguments must be a JSON object" };
    } catch (err) {
      return { call, error: `arguments were not valid JSON: ${(err as Error).message}` };
    }
  }

  private async runOne(call: ToolCall, args?: Record<string, unknown>, error?: string): Promise<ToolResult> {
    if (!args) return { ok: false, output: error ?? "invalid arguments" };
    if (this.opts.show) process.stderr.write(`  · ${call.name} ${summary(call.name, args)}\n`);

    // The harness's list comes first: a tool outside it never reaches the permission check.
    if (!this.allowed.has(call.name)) {
      return { ok: false, output: `Tool '${call.name}' is not available in this harness.` };
    }
    const extra = this.extra[call.name];
    if (extra) {
      try {
        const result = await extra.run(args);
        return { ok: result.ok, output: this.offload(result.output) };
      } catch (err) {
        return { ok: false, output: (err as Error).message };
      }
    }

    const what = needsApproval(this.cfg.mode, riskOf(call.name, args, this.opts.cwd));
    if (what && !(await this.approve(call.name, what))) {
      return { ok: false, output: `Denied: permission mode '${this.cfg.mode}' did not allow this action (${what}).` };
    }
    const result = await runTool(call.name, args, this.opts.cwd);
    return { ok: result.ok, output: this.offload(result.output) };
  }

  private async approve(tool: string, what: string): Promise<boolean> {
    if (!this.opts.ask) return false;
    if (this.always.has(tool)) return true;
    const answer = (
      await this.opts.ask(`  ? ox wants to ${what}\n    allow? [y]es / [n]o / [a]lways for ${tool} this session: `)
    )
      ?.trim()
      .toLowerCase();
    if (answer === "a" || answer === "always") {
      this.always.add(tool);
      return true;
    }
    return answer === "y" || answer === "yes";
  }

  /** Keep the context lean: long output goes to disk, the model sees both ends and where the rest is. */
  private offload(output: string): string {
    if (output.length <= OFFLOAD_CHARS) return output;
    const dir = join(oxDir(), "outputs");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${Date.now()}-${++this.offloaded}.txt`);
    writeFileSync(path, output);
    const hidden = output.length - HEAD_CHARS - TAIL_CHARS;
    return (
      `${output.slice(0, HEAD_CHARS)}\n` +
      `[... ${hidden} characters hidden. Full output saved to ${path}; use read_file with offset and limit to see more ...]\n` +
      output.slice(-TAIL_CHARS)
    );
  }
}

/** One short line describing a tool call, for the activity log. */
function summary(name: string, args: Record<string, unknown>): string {
  const key = name === "shell" ? "command" : name === "search" ? "pattern" : "path";
  return String(args[key] ?? "").split("\n")[0].slice(0, 100);
}
