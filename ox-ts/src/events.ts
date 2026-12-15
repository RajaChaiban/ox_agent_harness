// Sessions are append-only logs of events. The model's history is derived from the log,
// never edited in place, which also keeps the provider's prompt cache valid.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { oxDir } from "./config";
import type { Usage } from "./llm";

export type SessionEvent =
  | { type: "message"; message: Record<string, unknown> }
  | { type: "step"; usage: Usage; ms: number }
  | { type: "turn_end"; steps: number; usage: Usage; ms: number; apiMs?: number; hitLimit?: boolean };

export class EventLog {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(event: SessionEvent): void {
    appendFileSync(this.path, JSON.stringify({ at: Date.now(), ...event }) + "\n");
  }
}

export function readEvents(path: string): SessionEvent[] {
  if (!existsSync(path)) return [];
  const events: SessionEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A half-written last line after a crash: skip it.
    }
  }
  return events;
}

/** Rebuild the conversation (without the system prompt) from a session's events. */
export function toMessages(events: SessionEvent[]): Record<string, unknown>[] {
  return events.flatMap((e) => (e.type === "message" ? [e.message] : []));
}

function sessionDir(cwd: string): string {
  const id = createHash("sha1").update(cwd).digest("hex").slice(0, 12);
  return join(oxDir(), "sessions", id);
}

export function newSessionPath(cwd: string): string {
  return join(sessionDir(cwd), `${Date.now()}.jsonl`);
}

/** The most recent session file for this folder, if any. */
export function latestSessionPath(cwd: string): string | undefined {
  const dir = sessionDir(cwd);
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  return files.length ? join(dir, files[files.length - 1]) : undefined;
}

export interface SessionStats {
  turns: number;
  steps: number;
  usage: Usage;
  ms: number;
}

export function summarize(events: SessionEvent[]): SessionStats {
  const stats: SessionStats = { turns: 0, steps: 0, usage: { input: 0, output: 0, cached: 0 }, ms: 0 };
  for (const e of events) {
    if (e.type !== "turn_end") continue;
    stats.turns += 1;
    stats.steps += e.steps;
    stats.usage.input += e.usage.input;
    stats.usage.output += e.usage.output;
    stats.usage.cached += e.usage.cached;
    stats.ms += e.ms;
  }
  return stats;
}

export function formatStats(s: { steps: number; usage: Usage; ms: number }): string {
  const hit = s.usage.input > 0 ? Math.round((s.usage.cached / s.usage.input) * 100) : 0;
  return `${s.steps} step(s) · ${s.usage.input} in / ${s.usage.output} out tokens · ${hit}% cached · ${(s.ms / 1000).toFixed(1)}s`;
}
