// A stand-in for a long-lived `claude -p --input-format stream-json` process, for tests. No real process starts.
import type { LineProcess, SpawnLines } from "../src/claude-session";

/** How the fake answers one user message. */
export interface FakeTurn {
  /** The text the model "writes". */
  text?: string;
  usage?: Record<string, number>;
  /** API time of this turn; the fake reports it summed over the process's life, as claude does. */
  apiMs?: number;
  /** Report the turn as failed. */
  error?: boolean;
  /** Never answer (for timeouts). */
  silent?: boolean;
  /** End the output without a result, as if the process died. */
  die?: boolean;
  delayMs?: number;
}

export type Answer = (content: string, proc: FakeProcess) => FakeTurn;

export const USAGE = { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 7 };

let nextPid = 9000;

export class FakeProcess implements LineProcess {
  readonly pid = nextPid++;
  /** The content of every user message written to stdin, in order. */
  readonly sent: string[] = [];
  killed = false;
  private apiTotal = 0;
  private lines: (string | null)[] = [];
  private waiting: ((line: string | null) => void)[] = [];

  constructor(
    readonly args: string[],
    private answer: Answer,
  ) {}

  write(line: string): void {
    if (this.killed) throw new Error("write after kill");
    const message = JSON.parse(line);
    if (message.type !== "user" || message.message?.role !== "user") throw new Error(`not a user message: ${line}`);
    const content = String(message.message.content);
    this.sent.push(content);
    const turn = this.answer(content, this);
    if (turn.silent) return;
    const emit = () => {
      if (this.killed) return;
      if (turn.die) return this.end();
      this.apiTotal += turn.apiMs ?? 100;
      const text = turn.text ?? "";
      const events: object[] = [
        { type: "system", subtype: "init", session_id: "s" },
        { type: "stream_event", event: { type: "message_start" } },
        { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: text.slice(0, 5) } } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } },
        {
          type: "result",
          subtype: turn.error ? "error_during_execution" : "success",
          is_error: Boolean(turn.error),
          result: text,
          duration_api_ms: this.apiTotal,
          usage: turn.usage ?? USAGE,
        },
      ];
      this.push("not json: a stray line");
      for (const e of events) this.push(JSON.stringify(e));
    };
    if (turn.delayMs) setTimeout(emit, turn.delayMs);
    else queueMicrotask(emit);
  }

  next(): Promise<string | null> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  alive(): boolean {
    return !this.killed;
  }

  kill(): void {
    this.killed = true;
    this.end();
  }

  private end(): void {
    this.push(null);
  }

  private push(line: string | null): void {
    const waiter = this.waiting.shift();
    if (waiter) waiter(line);
    else this.lines.push(line);
  }
}

/** A spawner that records every fake process it starts. */
export function fakeSpawner(answer: Answer): { spawn: SpawnLines; procs: FakeProcess[] } {
  const procs: FakeProcess[] = [];
  const spawn: SpawnLines = (args) => {
    const proc = new FakeProcess(args, answer);
    procs.push(proc);
    return proc;
  };
  return { spawn, procs };
}
