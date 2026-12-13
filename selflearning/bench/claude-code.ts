// Arms N and X: one whole item handed to the claude command, which runs its own loop with native tool calling.
// The outreach tools reach it through the local MCP server, so the code-level rules still apply.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claudeCommand, mapUsage } from "../../ox-ts/src/claude-engine";
import type { Usage } from "../../ox-ts/src/llm";
import { SERVER_NAME } from "../gtm/mcp-server";
import { GTM_TOOL_NAMES } from "../gtm/tools";

export type NativeArm = "N" | "X";

/** What the `harness` column says for these arms. */
export const NATIVE_HARNESS: Record<NativeArm, string> = { N: "claude-code-native", X: "claude-code-default" };

const ERROR_CHARS = 600;

/** Runs the claude command with these arguments and this text on stdin, and returns what it printed. */
export type ClaudeCodeRun = (args: string[], stdin: string) => Promise<string>;

/** The outreach tools under the names Claude Code gives to MCP tools. */
export function mcpToolNames(): string[] {
  return GTM_TOOL_NAMES.map((name) => `mcp__${SERVER_NAME}__${name}`);
}

/** The --mcp-config content: start the tool server on one world folder. */
export function mcpConfig(worldDir: string): object {
  return {
    mcpServers: {
      [SERVER_NAME]: { command: process.execPath, args: [resolve(import.meta.dir, "../gtm/mcp-server.ts"), worldDir] },
    },
  };
}

/**
 * Arm N: the harness prompt replaces Claude Code's own, and its built-in tools are switched off.
 * Arm X: Claude Code's default prompt and tools stay, with the harness prompt appended.
 * In both, only the outreach tools are allowed to run; nothing bypasses the permission check.
 * --safe-mode cannot be used here: it switches off every MCP server, the one from --mcp-config
 * included (seen in a live run: the model had no tools). Instead the user's settings file, and with
 * it their plugins and hooks, is left out with --setting-sources, and --strict-mcp-config keeps
 * their other MCP servers out. The working folder is empty, so there are no project settings.
 */
export function claudeCodeArgs(arm: NativeArm, o: { model: string; mcpConfigPath: string; promptPath: string }): string[] {
  return [
    "-p",
    "--setting-sources",
    "project,local",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--mcp-config",
    o.mcpConfigPath,
    "--allowedTools",
    mcpToolNames().join(","),
    ...(arm === "N" ? ["--tools", "", "--system-prompt-file", o.promptPath] : ["--append-system-prompt-file", o.promptPath]),
    "--model",
    o.model,
    "--output-format",
    "json",
  ];
}

export interface ClaudeCodeResult {
  text: string;
  /** Claude Code's own turn count. */
  steps: number;
  usage: Usage;
  apiMs: number;
  /** Set when Claude Code reported the run as failed. The numbers above still count. */
  error?: string;
}

export function readClaudeCodeResult(stdout: string): ClaudeCodeResult {
  let out: any;
  try {
    out = JSON.parse(stdout);
  } catch {
    throw new Error(`claude gave output that is not JSON: ${stdout.slice(0, ERROR_CHARS)}`);
  }
  if (!out || typeof out !== "object") throw new Error(`claude gave output that is not JSON: ${stdout.slice(0, ERROR_CHARS)}`);
  const result: ClaudeCodeResult = {
    text: String(out.result ?? ""),
    steps: Number(out.num_turns ?? 0) || 0,
    usage: mapUsage(out.usage),
    apiMs: Number(out.duration_api_ms ?? 0) || 0,
  };
  if (out.is_error) result.error = `claude reported ${out.subtype ?? "an error"}: ${result.text.slice(0, ERROR_CHARS)}`.trim();
  return result;
}

export interface ClaudeCodeRunOptions {
  /** The command to start instead of the claude command. Tests pass a stand-in. */
  command?: string[];
  /** After the kill, how long to wait for the pipes to close before giving up on them. */
  graceMs?: number;
}

const DEFAULT_GRACE_MS = 1000;
/** No helper (taskkill, the process listing) may take longer than this. */
const HELPER_MS = 2500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs a short helper command and returns its stdout; gives up (and kills it) after HELPER_MS. */
async function helper(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const out = new Response(proc.stdout).text();
  const done = await Promise.race([Promise.all([out, proc.exited]).then(([text]) => text), sleep(HELPER_MS).then(() => null)]);
  if (done === null) {
    proc.kill();
    return "";
  }
  return done;
}

/** Every process below `root` in a list of [pid, parent pid] pairs. */
function below(root: number, pairs: [number, number][]): number[] {
  const found: number[] = [];
  let frontier = [root];
  while (frontier.length) {
    const next = pairs.filter(([pid, parent]) => frontier.includes(parent) && pid !== root && !found.includes(pid)).map(([pid]) => pid);
    found.push(...next);
    frontier = next;
  }
  return found;
}

/**
 * Kill the process `pid` and every process it started, children of children included, and no other.
 * `since` is when `pid` was started; `alive` says whether it is still running.
 *
 * On Windows a child keeps its parent's id even after the parent has exited, so the descendants are
 * found from the process listing, and only those started after `since` count: an id that was reused
 * by a later, unrelated process cannot have a child older than the run. The root itself is killed by
 * id only while it is known to be running, for the same reason. Elsewhere an orphan is adopted by
 * init and can no longer be told apart; the children still attached are killed.
 */
export async function killProcessTree(pid: number, since: number, alive: boolean): Promise<void> {
  if (process.platform === "win32") {
    const listing = await helper([
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
    ]);
    const rows = listing
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter((r) => r.length === 3 && r.every(Number.isFinite));
    // If the root has exited and its id was taken by a later process, that process's children are not ours.
    const reusedAt = alive ? undefined : rows.find(([p]) => p === pid)?.[2];
    // A second of slack: the start time is taken just before the spawn, on another clock.
    const ours = rows
      .filter(([, parent, created]) => created >= since - 1000 && !(reusedAt !== undefined && parent === pid && created >= reusedAt))
      .map(([p, parent]) => [p, parent] as [number, number]);
    const targets = [...(alive ? [pid] : []), ...below(pid, ours)];
    if (!targets.length) return;
    // /T also takes any child started after the listing. Ids that have exited are reported and skipped.
    await helper(["taskkill", "/F", "/T", ...targets.flatMap((p) => ["/PID", String(p)])]);
    return;
  }
  const listing = await helper(["ps", "-A", "-o", "pid=,ppid="]);
  const pairs = listing
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 2 && r.every(Number.isFinite)) as [number, number][];
  for (const p of [...(alive ? [pid] : []), ...below(pid, alive ? pairs : [])]) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/**
 * The real runner: an empty temporary working folder, one process, and a hard time limit. At the
 * limit the whole process tree is killed and the pipes get a short grace to close; a process that
 * still holds them (outside the tree) cannot keep the job waiting. The limit is checked against the
 * wall clock every second as well as by a timer, so a timer that runs late after the PC slept still
 * ends the job as soon as it wakes.
 */
export function makeClaudeCodeRun(timeoutMs: number, o: ClaudeCodeRunOptions = {}): ClaudeCodeRun {
  let workDir: string | undefined;
  const graceMs = o.graceMs ?? DEFAULT_GRACE_MS;
  return async (args, stdin) => {
    if (!workDir) {
      const made = mkdtempSync(join(tmpdir(), "ox-claude-code-"));
      workDir = made;
      process.on("exit", () => rmSync(made, { recursive: true, force: true }));
    }
    const started = Date.now();
    const proc = Bun.spawn([...(o.command ?? claudeCommand()), ...args], {
      cwd: workDir,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    let exited = false;
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited.finally(() => (exited = true))]);
    // Once the limit is reached nothing awaits this any more; a late failure must not go unhandled.
    output.catch(() => {});

    let stopTimers = () => {};
    const limit = new Promise<"limit">((resolve) => {
      const timer = setTimeout(() => resolve("limit"), timeoutMs);
      const clock = setInterval(() => Date.now() - started >= timeoutMs && resolve("limit"), Math.min(1000, timeoutMs));
      stopTimers = () => {
        clearTimeout(timer);
        clearInterval(clock);
      };
    });
    const first = await Promise.race([output, limit]).finally(stopTimers);
    if (first === "limit") {
      await killProcessTree(proc.pid, started, !exited && proc.exitCode === null).catch(() => {});
      await Promise.race([output.catch(() => {}), sleep(graceMs)]);
      throw new Error(`time limit of ${timeoutMs / 1000} seconds reached; the claude process and its children were killed`);
    }
    const [stdout, stderr, code] = first;
    // A failed run still prints its JSON result, with is_error set; that is read by the caller.
    if (code !== 0 && !stdout.trim().startsWith("{")) {
      throw new Error(`claude exited with code ${code}: ${(stdout + stderr).trim().slice(0, ERROR_CHARS)}`);
    }
    return stdout;
  };
}
