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

/** The real runner: an empty temporary working folder, one process, killed at the time limit. */
export function makeClaudeCodeRun(timeoutMs: number): ClaudeCodeRun {
  let workDir: string | undefined;
  return async (args, stdin) => {
    if (!workDir) {
      const made = mkdtempSync(join(tmpdir(), "ox-claude-code-"));
      workDir = made;
      process.on("exit", () => rmSync(made, { recursive: true, force: true }));
    }
    const proc = Bun.spawn([...claudeCommand(), ...args], {
      cwd: workDir,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (timedOut) throw new Error(`time limit of ${timeoutMs / 1000} seconds reached`);
    // A failed run still prints its JSON result, with is_error set; that is read by the caller.
    if (code !== 0 && !stdout.trim().startsWith("{")) {
      throw new Error(`claude exited with code ${code}: ${(stdout + stderr).trim().slice(0, ERROR_CHARS)}`);
    }
    return stdout;
  };
}
