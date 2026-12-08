// The agent loop. A step is one model request plus the tools it asks for.
// A turn is as many steps as it takes until the model answers without calling a tool.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { oxDir, type Config } from "./config";
import type { EventLog } from "./events";
import { addUsage, chat, zeroUsage, type ToolCall, type Usage } from "./llm";
import { needsApproval } from "./perm";
import { TOOL_SPECS, riskOf, runTool, type ToolResult } from "./tools";

const MAX_STEPS = 50;
/** Tool output longer than this is saved to a file; the model gets the two ends and the path. */
const OFFLOAD_CHARS = 12_000;
const HEAD_CHARS = 4_000;
const TAIL_CHARS = 2_000;

const BASE_PROMPT = [
  "You are ox, a coding agent working in the user's project through tools.",
  "Be brief. Read before you edit. Prefer edit_file for small changes.",
  "Ask for several tool calls in one reply whenever they do not depend on each other; each extra round-trip costs time and money.",
  "After changing code, run the project's checks when a shell command for them is obvious.",
  "If a tool call is denied, do not retry it; say what you needed and why.",
  "Finish with a short plain summary of what you did or found.",
].join(" ");

/** Built once per session and never changed, so the provider can cache it. No dates or counters. */
export function systemPrompt(cwd: string): string {
  let prompt = `${BASE_PROMPT}\nWorkspace: ${cwd}\nOperating system: ${process.platform}`;
  const rules = join(cwd, "AGENTS.md");
  if (existsSync(rules)) prompt += `\n\nProject instructions from AGENTS.md:\n${readFileSync(rules, "utf8")}`;
  return prompt;
}

export interface TurnResult {
  text: string;
  steps: number;
  usage: Usage;
  ms: number;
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
}

export class Agent {
  readonly messages: Record<string, unknown>[];
  /** One entry per tool call, for `ask --json`. */
  readonly toolLog: { name: string; arguments: string; ok: boolean }[] = [];
  private always = new Set<string>();
  private offloaded = 0;

  constructor(private opts: AgentOptions) {
    this.messages = [{ role: "system", content: systemPrompt(opts.cwd) }, ...(opts.history ?? [])];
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
    this.record({ role: "user", content: prompt });

    for (let steps = 1; steps <= MAX_STEPS; steps++) {
      const stepStarted = performance.now();
      let printed = false;
      const reply = await chat(this.cfg, this.messages, TOOL_SPECS, (text) => {
        if (!this.opts.show) return;
        process.stdout.write(text);
        printed = true;
      });
      if (printed) process.stdout.write("\n");
      addUsage(usage, reply.usage);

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
        const result = { text: reply.text, steps, usage, ms: performance.now() - started };
        this.opts.log.append({ type: "turn_end", steps, usage, ms: result.ms });
        return result;
      }

      const results = await this.runCalls(reply.calls);
      reply.calls.forEach((call, i) => {
        this.toolLog.push({ name: call.name, arguments: call.arguments, ok: results[i].ok });
        this.record({ role: "tool", tool_call_id: call.id, content: results[i].output });
      });
      this.opts.log.append({ type: "step", usage: reply.usage, ms: performance.now() - stepStarted });
    }
    throw new Error(`stopped after ${MAX_STEPS} steps without a final answer`);
  }

  /** Read-only calls in one step run together; anything that changes state runs in order. */
  private async runCalls(calls: ToolCall[]): Promise<ToolResult[]> {
    const parsed = calls.map((call) => this.parse(call));
    const allReads = parsed.every((p) => p.args && riskOf(p.call.name, p.args, this.opts.cwd).kind === "read");
    if (allReads) return Promise.all(parsed.map((p) => this.runOne(p.call, p.args, p.error)));
    const results: ToolResult[] = [];
    for (const p of parsed) results.push(await this.runOne(p.call, p.args, p.error));
    return results;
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
