// Built-in tools: files, search and shell.
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

const MAX_LISTED = 500;
const MAX_MATCHES = 200;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const SHELL_TIMEOUT_MS = 120_000;
const SKIP_DIRS = new Set([".git", "target", "node_modules", ".venv", "__pycache__", "dist"]);

function tool(name: string, description: string, properties: object, required: string[]) {
  return {
    type: "function",
    function: { name, description, parameters: { type: "object", properties, required } },
  };
}

/**
 * Tool definitions in the OpenAI function-calling format.
 * This must stay byte-identical between requests, or the provider's prompt cache misses.
 */
export const TOOL_SPECS = Object.freeze([
  tool(
    "read_file",
    "Read a text file. Lines are numbered. Use offset and limit for large files.",
    {
      path: { type: "string" },
      offset: { type: "integer", description: "First line to read, starting at 1" },
      limit: { type: "integer", description: "Number of lines, default 2000" },
    },
    ["path"],
  ),
  tool(
    "write_file",
    "Create a file or replace its whole content. Parent folders are created.",
    { path: { type: "string" }, content: { type: "string" } },
    ["path", "content"],
  ),
  tool(
    "edit_file",
    "Replace exact text in a file. old_string must match once unless replace_all is true.",
    {
      path: { type: "string" },
      old_string: { type: "string" },
      new_string: { type: "string" },
      replace_all: { type: "boolean" },
    },
    ["path", "old_string", "new_string"],
  ),
  tool(
    "list_files",
    "List files under a folder, recursively. Skips .git, node_modules and similar.",
    {
      path: { type: "string", description: "Folder, default the workspace" },
      contains: { type: "string", description: "Only paths containing this text" },
    },
    [],
  ),
  tool(
    "search",
    "Find lines containing a literal string in files under a folder.",
    {
      pattern: { type: "string" },
      path: { type: "string", description: "Folder, default the workspace" },
    },
    ["pattern"],
  ),
  tool(
    "shell",
    "Run a shell command in the workspace (PowerShell on Windows, sh elsewhere). Times out after 120 seconds.",
    { command: { type: "string" } },
    ["command"],
  ),
]);

/** What a tool call would touch. Used to decide whether approval is needed. */
export type Risk =
  | { kind: "read" }
  | { kind: "write-inside" }
  | { kind: "write-outside" }
  | { kind: "shell"; command: string }
  | { kind: "unknown" };

export interface ToolResult {
  ok: boolean;
  output: string;
}

type Args = Record<string, unknown>;

/** A tool defined outside this file and handed to the agent. Its own code holds its rules. */
export interface ExtraTool {
  /** Same shape as an entry of TOOL_SPECS. */
  spec: unknown;
  /** "read" calls in one step may run together; "write" calls run in order. */
  risk: "read" | "write";
  run: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export function isInside(cwd: string, target: string): boolean {
  const rel = relative(cwd, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function riskOf(name: string, args: Args, cwd: string): Risk {
  switch (name) {
    case "read_file":
    case "list_files":
    case "search":
      return { kind: "read" };
    case "write_file":
    case "edit_file": {
      const target = resolve(cwd, String(args.path ?? ""));
      return { kind: isInside(cwd, target) ? "write-inside" : "write-outside" };
    }
    case "shell":
      return { kind: "shell", command: String(args.command ?? "") };
    default:
      return { kind: "unknown" };
  }
}

function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`missing string argument '${key}'`);
  return value;
}

/** Run one tool. Failures come back as a result the model can read, never as a thrown error. */
export async function runTool(name: string, args: Args, cwd: string): Promise<ToolResult> {
  try {
    switch (name) {
      case "read_file":
        return ok(await readLines(resolve(cwd, text(args, "path")), Number(args.offset ?? 1), Number(args.limit ?? 2000)));
      case "write_file":
        return ok(await writeWhole(resolve(cwd, text(args, "path")), text(args, "content")));
      case "edit_file":
        return ok(
          await edit(
            resolve(cwd, text(args, "path")),
            text(args, "old_string"),
            text(args, "new_string"),
            args.replace_all === true,
          ),
        );
      case "list_files":
        return ok(await listFiles(resolve(cwd, String(args.path ?? ".")), String(args.contains ?? "")));
      case "search":
        return ok(await search(resolve(cwd, String(args.path ?? ".")), text(args, "pattern")));
      case "shell":
        return await shell(text(args, "command"), cwd, SHELL_TIMEOUT_MS);
      default:
        return { ok: false, output: `unknown tool '${name}'` };
    }
  } catch (err) {
    return { ok: false, output: (err as Error).message };
  }
}

const ok = (output: string): ToolResult => ({ ok: true, output });

async function readLines(path: string, offset: number, limit: number): Promise<string> {
  const lines = (await readFile(path, "utf8")).split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const start = Math.max(1, Math.floor(offset) || 1);
  const picked = lines.slice(start - 1, start - 1 + Math.max(1, Math.floor(limit) || 2000));
  if (picked.length === 0) return "[no lines in that range]";
  return picked.map((line, i) => `${String(start + i).padStart(5)}  ${line}`).join("\n");
}

async function writeWhole(path: string, content: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return `wrote ${Buffer.byteLength(content)} bytes to ${path}`;
}

async function edit(path: string, oldText: string, newText: string, replaceAll: boolean): Promise<string> {
  if (!oldText) throw new Error("old_string is empty");
  const content = await readFile(path, "utf8");
  const count = content.split(oldText).length - 1;
  if (count === 0) throw new Error("old_string was not found in the file");
  if (count > 1 && !replaceAll) {
    throw new Error(`old_string matches ${count} places; add surrounding text or set replace_all`);
  }
  // split/join avoids the special meaning of "$" in String.replace replacements.
  const updated = replaceAll
    ? content.split(oldText).join(newText)
    : content.slice(0, content.indexOf(oldText)) + newText + content.slice(content.indexOf(oldText) + oldText.length);
  await writeFile(path, updated);
  return `replaced ${replaceAll ? count : 1} occurrence(s) in ${path}`;
}

/** Collect files under `root`, skipping build and dependency folders. */
async function walk(root: string, cap = 50_000): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length && files.length < cap) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
      } else if (files.length < cap) {
        files.push(full);
      }
    }
  }
  return files.sort();
}

const rel = (root: string, path: string) => relative(root, path).replaceAll("\\", "/");

async function listFiles(root: string, contains: string): Promise<string> {
  if (!(await stat(root)).isDirectory()) throw new Error(`${root} is not a folder`);
  const all = (await walk(root)).map((f) => rel(root, f)).filter((f) => !contains || f.includes(contains));
  if (all.length === 0) return "[no files]";
  const shown = all.slice(0, MAX_LISTED);
  const more = all.length > shown.length ? `\n[${all.length - shown.length} more not shown]` : "";
  return shown.join("\n") + more;
}

async function search(root: string, pattern: string): Promise<string> {
  if (!pattern) throw new Error("pattern is empty");
  const info = await stat(root);
  const files = info.isFile() ? [root] : await walk(root);
  const base = info.isFile() ? dirname(root) : root;
  const hits: string[] = [];
  for (const file of files) {
    let content: string;
    try {
      if ((await stat(file)).size > MAX_SEARCH_FILE_BYTES) continue;
      content = await readFile(file, "utf8");
    } catch {
      continue;
    }
    if (content.includes("\u0000")) continue; // binary
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(pattern)) continue;
      hits.push(`${rel(base, file)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      if (hits.length >= MAX_MATCHES) return hits.join("\n") + "\n[more matches not shown]";
    }
  }
  return hits.length ? hits.join("\n") : "[no matches]";
}

async function shell(command: string, cwd: string, timeoutMs: number): Promise<ToolResult> {
  const argv =
    process.platform === "win32"
      ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", command]
      : ["sh", "-c", command];
  const proc = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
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

  let output = stdout.trimEnd();
  if (stderr.trim()) output += `${output ? "\n" : ""}[stderr]\n${stderr.trimEnd()}`;
  if (timedOut) return { ok: false, output: `${output}\n[killed after ${timeoutMs / 1000} seconds]` };
  return { ok: code === 0, output: `${output}\n[exit code ${code}]` };
}
