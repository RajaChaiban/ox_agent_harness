// An engine that keeps one `claude` process open for a whole job and sends it only what is new each step.
// Claude Code keeps the history; ox stays the loop. Messages go in and out as stream-json lines.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALL_TIMEOUT_MS, RETRY_NOTE, claudeCommand, mapUsage, parseReply, renderTranscript } from "./claude-engine";
import type { Config } from "./config";
import { addUsage, type ChatFn, type Reply, type ToolCall, type Usage } from "./llm";

const ERROR_CHARS = 600;

/** A long-lived process that talks in lines. Tests pass a fake one. */
export interface LineProcess {
  readonly pid: number;
  /** Write one line (a newline is added) to its stdin. */
  write(line: string): void;
  /** The next line it printed, or null once its output has ended. */
  next(): Promise<string | null>;
  /** False once the process has exited or been killed. */
  alive(): boolean;
  kill(): void;
}

/** Starts the claude command with these arguments. `--system-prompt <text>` may be turned into a file. */
export type SpawnLines = (args: string[]) => LineProcess;

/** An engine with a process behind it. The job that uses it calls close() when it ends. */
export type SessionChat = ChatFn & { close(): void };

export interface SessionOptions {
  /** One step may not take longer than this; the process is killed. */
  timeoutMs?: number;
}

type Message = Record<string, any>;

/** The shorter answer rule: calls without text, or text without calls. The long form still parses. */
export function shortProtocolPrompt(tools: unknown): string {
  const list = Array.isArray(tools) ? tools : [];
  if (!list.length) {
    return ["", "", "You have no tools in this conversation.", 'Answer with one JSON object and nothing else: {"text": string}'].join("\n");
  }
  return [
    "",
    "",
    `You act only through these tools, given as JSON:\n${JSON.stringify(list)}`,
    "",
    "Answer with one JSON object and nothing else.",
    'To call tools: {"calls": [{"name": string, "arguments": object}]}',
    'To finish: {"text": string}',
    "Each TOOL RESULT comes back as the next message; then answer again the same way.",
  ].join("\n");
}

/** One message reduced to what decides whether a conversation continues the one the process holds. */
function messageKey(m: Message): string {
  if (m.role === "assistant") {
    const calls = ((m.tool_calls ?? []) as Message[]).map((c) => [String(c.function?.name ?? ""), String(c.function?.arguments ?? "")]);
    return JSON.stringify(["assistant", String(m.content ?? ""), calls]);
  }
  if (m.role === "tool") return JSON.stringify(["tool", String(m.tool_call_id ?? ""), String(m.content ?? "")]);
  return JSON.stringify([String(m.role ?? "user"), String(m.content ?? "")]);
}

/** The key of the assistant message the agent will record for this reply. */
const replyKey = (text: string, calls: ToolCall[]) => JSON.stringify(["assistant", text, calls.map((c) => [c.name, c.arguments])]);

interface Answer {
  result: string;
  usage: Usage;
  apiMs: number;
  ttftMs: number;
}

/** Build the engine around a process starter. Tests pass a fake; `claudeSession()` uses the real one. */
export function makeClaudeSession(spawn: SpawnLines, opts: SessionOptions = {}): SessionChat {
  const timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  let proc: LineProcess | undefined;
  let system = "";
  let model = "";
  /** Keys of the messages (after the system one) the open process has seen, its own replies included. */
  let seen: string[] = [];
  /** claude reports API time summed over the process's life; each step gets the difference. */
  let apiTotal = 0;
  let spawnedAt = 0;
  let startMs: number | undefined;

  const close = () => {
    proc?.kill();
    proc = undefined;
    seen = [];
    apiTotal = 0;
  };

  const open = (args: string[]) => {
    close();
    spawnedAt = performance.now();
    startMs = undefined;
    proc = spawn(args);
  };

  /** Read lines until the result for the message just sent. Kills the process on any failure. */
  const ask = async (text: string): Promise<Answer> => {
    const p = proc!;
    const sentAt = performance.now();
    const deadline = sentAt + timeoutMs;
    let ttftMs: number | undefined;
    let streamed = "";
    try {
      p.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
    } catch (err) {
      close();
      throw new Error(`could not write to claude: ${(err as Error).message}`);
    }
    for (;;) {
      const left = deadline - performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), Math.max(0, left))));
      const line = await Promise.race([p.next(), timedOut]);
      clearTimeout(timer);
      if (line === "timeout") {
        close();
        throw new Error(`claude was stopped after ${timeoutMs / 1000} seconds`);
      }
      if (line === null) {
        close();
        throw new Error("claude stopped before it answered");
      }
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // Not an event: a stray line on stdout. The result line is what counts.
      }
      if (event?.type === "system" && event.subtype === "init" && startMs === undefined) {
        startMs = performance.now() - spawnedAt;
      } else if (event?.type === "stream_event" && event.event?.delta?.type === "text_delta") {
        ttftMs ??= performance.now() - sentAt;
      } else if (event?.type === "assistant") {
        for (const part of event.message?.content ?? []) if (part?.type === "text") streamed += String(part.text ?? "");
      } else if (event?.type === "result") {
        if (event.is_error) {
          close();
          throw new Error(`claude reported an error: ${String(event.result ?? event.subtype ?? "").slice(0, ERROR_CHARS)}`);
        }
        const total = Number(event.duration_api_ms ?? 0) || 0;
        const apiMs = Math.max(0, total - apiTotal);
        apiTotal = total;
        return {
          result: typeof event.result === "string" ? event.result : streamed,
          usage: mapUsage(event.usage),
          apiMs,
          ttftMs: ttftMs ?? performance.now() - sentAt,
        };
      }
    }
  };

  const chat = async (cfg: Config, messages: unknown[], tools: unknown, onText = (_: string) => {}): Promise<Reply> => {
    const [first, ...rest] = messages as Message[];
    const wantSystem = String(first?.content ?? "") + shortProtocolPrompt(tools);
    const wantModel = cfg.model.includes("/") ? "haiku" : cfg.model;
    const keys = rest.map(messageKey);
    const continues =
      proc !== undefined &&
      proc.alive() &&
      wantSystem === system &&
      wantModel === model &&
      keys.length > seen.length &&
      seen.every((key, i) => keys[i] === key);

    let from = seen.length;
    let started: number | undefined;
    if (!continues) {
      system = wantSystem;
      model = wantModel;
      open(sessionArgs(system, model));
      from = 0;
    }
    let answer = await ask(renderTranscript(rest, from));
    if (!continues) started = startMs;
    const usage = answer.usage;
    let apiMs = answer.apiMs;
    const ttftMs = answer.ttftMs;
    let parsed = parseReply(answer.result);
    if (!parsed) {
      answer = await ask(RETRY_NOTE);
      addUsage(usage, answer.usage);
      apiMs += answer.apiMs;
      parsed = parseReply(answer.result);
      if (!parsed) {
        // A second miss ends the turn with the raw text. The session cannot be trusted after that.
        close();
        parsed = { text: answer.result, calls: [] };
      }
    }
    if (proc) seen = [...keys, replyKey(parsed.text, parsed.calls)];
    if (parsed.text) onText(parsed.text);
    const reply: Reply = { text: parsed.text, calls: parsed.calls, usage, apiMs, ttftMs };
    if (started !== undefined) reply.startMs = started;
    return reply;
  };

  return Object.assign(chat, { close });
}

/** The same isolation as the one-shot engine, with stream-json in and out. */
export function sessionArgs(system: string, model: string): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--safe-mode",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--tools",
    "",
    "--system-prompt",
    system,
    "--model",
    model,
  ];
}

let workDir: string | undefined;
/** Every process started here, so none outlives ox even if a job forgets to close. */
const live = new Set<LineProcess>();
let exitHookSet = false;

/**
 * The real starter. Runs in an empty temporary folder so claude finds no project files; the system
 * prompt goes in a file, removed when the process ends. On Windows claude.exe is spawned directly.
 */
export const spawnClaudeLines: SpawnLines = (args) => {
  if (!workDir) {
    const made = mkdtempSync(join(tmpdir(), "ox-claude-"));
    workDir = made;
    process.on("exit", () => rmSync(made, { recursive: true, force: true }));
  }
  if (!exitHookSet) {
    exitHookSet = true;
    process.on("exit", () => {
      for (const p of live) p.kill();
    });
  }
  const promptDir = mkdtempSync(join(tmpdir(), "ox-claude-prompt-"));
  const argv = [...args];
  const at = argv.indexOf("--system-prompt");
  if (at >= 0) {
    const file = join(promptDir, "system.txt");
    writeFileSync(file, argv[at + 1]);
    argv.splice(at, 2, "--system-prompt-file", file);
  }
  const proc = Bun.spawn([...claudeCommand(), ...argv], { cwd: workDir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });

  const lines: string[] = [];
  const waiting: ((line: string | null) => void)[] = [];
  const push = (line: string | null) => {
    const waiter = waiting.shift();
    if (waiter) waiter(line);
    else if (line !== null) lines.push(line);
  };
  let exited = false;
  let ended = false;
  const handle: LineProcess = {
    pid: proc.pid,
    write(line) {
      proc.stdin.write(line + "\n");
      proc.stdin.flush();
    },
    next() {
      if (lines.length) return Promise.resolve(lines.shift()!);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => waiting.push(resolve));
    },
    alive: () => !exited,
    kill() {
      if (exited) return;
      try {
        proc.stdin.end();
      } catch {
        // Already closed.
      }
      proc.kill();
    },
  };
  live.add(handle);

  // Read stdout into lines; stderr is drained so the process never blocks on a full pipe.
  (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const bytes of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        pending += decoder.decode(bytes, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          push(pending.slice(0, newline).replace(/\r$/, ""));
          pending = pending.slice(newline + 1);
        }
      }
    } catch {
      // The pipe broke because the process was killed.
    }
    if (pending.trim()) push(pending);
    ended = true;
    push(null);
  })();
  void new Response(proc.stderr).text().catch(() => "");
  proc.exited.then(() => {
    exited = true;
    live.delete(handle);
    rmSync(promptDir, { recursive: true, force: true });
  });
  return handle;
};

/** A new session engine on the real claude command. One per job: it holds that job's process. */
export const claudeSession = (opts?: SessionOptions): SessionChat => makeClaudeSession(spawnClaudeLines, opts);
