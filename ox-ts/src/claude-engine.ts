// An engine that uses the `claude` command as the model: one process per step, its own tools switched off.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "./config";
import { addUsage, type ChatFn, type Reply, type ToolCall, type Usage } from "./llm";

export const RETRY_NOTE = "USER:\nYour last answer was not valid JSON. Answer again with only the JSON object.";
const ERROR_CHARS = 600;
/** One model call may not run longer than this; the process is killed so none is left behind. */
export const CALL_TIMEOUT_MS = Number(process.env.OX_CLAUDE_TIMEOUT_MS) || 180_000;

/** Runs the claude command with these arguments and this text on stdin, and returns what it printed. */
export type ClaudeRun = (args: string[], stdin: string) => Promise<string>;

type Message = Record<string, any>;

/** The rule for answering, and the tools, added after the harness's own prompt. Same tools, same bytes. */
export function protocolPrompt(tools: unknown): string {
  const list = Array.isArray(tools) ? tools : [];
  const toolText = list.length
    ? `You act only through these tools, given as JSON:\n${JSON.stringify(list)}`
    : "You have no tools in this conversation, so `calls` must be empty.";
  return [
    "",
    "",
    toolText,
    "",
    "Answer with one JSON object and nothing else:",
    '{"text": string, "calls": [{"name": string, "arguments": object}]}',
    "Leave `calls` empty when you are finished; then `text` is your final answer.",
    "After you ask for calls you will be given each TOOL RESULT, and you answer again in the same form.",
  ].join("\n");
}

/**
 * The conversation after the system message, as plain text. Same input, same bytes.
 * `from` skips the first messages in the output; they are still read for tool names.
 */
export function renderTranscript(messages: unknown[], from = 0): string {
  const names = new Map<string, string>();
  const parts: string[] = [];
  for (const [i, m] of (messages as Message[]).entries()) {
    const keep = i >= from;
    if (m.role === "assistant") {
      const calls = ((m.tool_calls ?? []) as Message[]).map((c) => {
        names.set(String(c.id), String(c.function?.name ?? ""));
        let args: unknown = c.function?.arguments ?? "";
        try {
          args = JSON.parse(String(args));
        } catch {
          // Keep what the model wrote, so it can see its own mistake.
        }
        return { name: c.function?.name, arguments: args };
      });
      if (keep) parts.push(`ASSISTANT:\n${JSON.stringify({ text: String(m.content ?? ""), calls })}`);
    } else if (m.role === "tool") {
      const id = String(m.tool_call_id ?? "");
      if (keep) parts.push(`TOOL RESULT ${names.get(id) ?? "unknown"} (${id}):\n${String(m.content ?? "")}`);
    } else if (keep) {
      parts.push(`USER:\n${String(m.content ?? "")}`);
    }
  }
  return parts.join("\n\n");
}

/** Read the model's JSON answer. Returns null when it is not in the agreed form. */
export function parseReply(text: string): { text: string; calls: ToolCall[] } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let value: any;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!("text" in value) && !("calls" in value)) return null;
  const rawCalls = value.calls ?? [];
  if (!Array.isArray(rawCalls)) return null;
  const calls: ToolCall[] = [];
  for (const [i, c] of rawCalls.entries()) {
    if (!c || typeof c.name !== "string" || !c.name) return null;
    const args = c.arguments ?? {};
    calls.push({ id: `call_${i}`, name: c.name, arguments: typeof args === "string" ? args : JSON.stringify(args) });
  }
  // A caller that asked for JSON as its final answer may get it as an object here; keep it as text.
  const answer = typeof value.text === "string" ? value.text : value.text && typeof value.text === "object" ? JSON.stringify(value.text) : "";
  return { text: answer, calls };
}

/** Claude reports new, newly cached and cache-read input separately; ox counts all three as input. */
export function mapUsage(u: Record<string, number> | undefined): Usage {
  const n = (key: string) => Number(u?.[key] ?? 0) || 0;
  return {
    input: n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens"),
    output: n("output_tokens"),
    cached: n("cache_read_input_tokens"),
  };
}

/** Build the engine around a process runner. Tests pass a fake runner; `claudeChat` uses the real one. */
export function makeClaudeChat(run: ClaudeRun): ChatFn {
  const once = async (args: string[], stdin: string) => {
    const stdout = await run(args, stdin);
    let out: any;
    try {
      out = JSON.parse(stdout);
    } catch {
      throw new Error(`claude gave output that is not JSON: ${stdout.slice(0, ERROR_CHARS)}`);
    }
    if (!out || typeof out !== "object" || out.is_error) {
      throw new Error(`claude reported an error: ${stdout.slice(0, ERROR_CHARS)}`);
    }
    return { result: String(out.result ?? ""), usage: mapUsage(out.usage), apiMs: Number(out.duration_api_ms ?? 0) || 0 };
  };

  return async (cfg: Config, messages: unknown[], tools: unknown, onText = () => {}): Promise<Reply> => {
    const [first, ...rest] = messages as Message[];
    const system = String(first?.content ?? "") + protocolPrompt(tools);
    // The HTTP default is a gateway id such as "vendor/model"; this engine needs a Claude alias.
    const model = cfg.model.includes("/") ? "haiku" : cfg.model;
    const args = [
      "-p",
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
      "--output-format",
      "json",
    ];
    const transcript = renderTranscript(rest);

    let answer = await once(args, transcript);
    const usage = answer.usage;
    let apiMs = answer.apiMs;
    let parsed = parseReply(answer.result);
    if (!parsed) {
      answer = await once(args, `${transcript}\n\n${RETRY_NOTE}`);
      addUsage(usage, answer.usage);
      apiMs += answer.apiMs;
      // A second miss ends the turn: the raw text is the final answer.
      parsed = parseReply(answer.result) ?? { text: answer.result, calls: [] };
    }
    if (parsed.text) onText(parsed.text);
    return { text: parsed.text, calls: parsed.calls, usage, apiMs };
  };
}

/** How to start claude here. On Windows `claude` is a script; the program beside it is run directly. */
export function claudeCommand(): string[] {
  if (process.env.OX_CLAUDE_BIN) return [process.env.OX_CLAUDE_BIN];
  const found = Bun.which("claude");
  if (!found) throw new Error("the claude command was not found on PATH");
  if (process.platform !== "win32") return [found];
  const exe = join(dirname(found), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  if (existsSync(exe)) return [exe];
  const lower = found.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return ["cmd", "/c", found];
  if (lower.endsWith(".ps1")) return ["powershell", "-NoProfile", "-NonInteractive", "-File", found];
  return [found];
}

let workDir: string | undefined;

/**
 * The real runner. Runs in an empty temporary folder so claude finds no project files.
 * The system prompt goes in a file (--system-prompt-file): a long multi-line argument is
 * fragile on Windows and limited to about 32,000 characters.
 */
const runClaude: ClaudeRun = async (args, stdin) => {
  if (!workDir) {
    const made = mkdtempSync(join(tmpdir(), "ox-claude-"));
    workDir = made;
    process.on("exit", () => rmSync(made, { recursive: true, force: true }));
  }
  const promptDir = mkdtempSync(join(tmpdir(), "ox-claude-prompt-"));
  try {
    const argv = [...args];
    const at = argv.indexOf("--system-prompt");
    if (at >= 0) {
      const file = join(promptDir, "system.txt");
      writeFileSync(file, argv[at + 1]);
      argv.splice(at, 2, "--system-prompt-file", file);
    }
    const proc = Bun.spawn([...claudeCommand(), ...argv], {
      cwd: workDir,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, CALL_TIMEOUT_MS);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (timedOut) throw new Error(`claude was stopped after ${CALL_TIMEOUT_MS / 1000} seconds`);
    if (code !== 0) throw new Error(`claude exited with code ${code}: ${(stdout + stderr).trim().slice(0, ERROR_CHARS)}`);
    return stdout;
  } finally {
    rmSync(promptDir, { recursive: true, force: true });
  }
};

export const claudeChat: ChatFn = makeClaudeChat(runClaude);
