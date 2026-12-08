// A harness is what surrounds the model for one kind of work: its prompt, its tools and its step limit.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Harness {
  name: string;
  version: number;
  /** One sentence saying when to use this harness. */
  description: string;
  prompt: string;
  /** Names of the tools the model may see and call. */
  tools: string[];
  maxSteps: number;
  /** Short rules learned from earlier runs, added after the prompt. */
  lessons: string[];
}

const BASE_PROMPT = [
  "You are ox, a coding agent working in the user's project through tools.",
  "Be brief. Read before you edit. Prefer edit_file for small changes.",
  "Ask for several tool calls in one reply whenever they do not depend on each other; each extra round-trip costs time and money.",
  "After changing code, run the project's checks when a shell command for them is obvious.",
  "If a tool call is denied, do not retry it; say what you needed and why.",
  "Finish with a short plain summary of what you did or found.",
].join(" ");

/** What ox does when no harness file is given: every built-in tool, 50 steps. */
export const GENERAL_HARNESS: Harness = Object.freeze({
  name: "general",
  version: 1,
  description: "Use for any coding work in a project folder.",
  prompt: BASE_PROMPT,
  tools: ["read_file", "write_file", "edit_file", "list_files", "search", "shell"],
  maxSteps: 50,
  lessons: [],
});

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Read a harness from a JSON file. Throws naming the field that is missing or of the wrong type. */
export function loadHarness(path: string): Harness {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cannot read harness ${path}: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`harness ${path}: must be a JSON object`);
  const bad = (field: string, want: string) => new Error(`harness ${path}: '${field}' must be ${want}`);
  for (const field of ["name", "description", "prompt"]) {
    if (typeof raw[field] !== "string" || !raw[field]) throw bad(field, "a non-empty string");
  }
  if (typeof raw.version !== "number") throw bad("version", "a number");
  if (!isStrings(raw.tools)) throw bad("tools", "an array of strings");
  if (!Number.isInteger(raw.maxSteps) || (raw.maxSteps as number) < 1) throw bad("maxSteps", "a positive integer");
  if (!isStrings(raw.lessons)) throw bad("lessons", "an array of strings");
  return {
    name: raw.name as string,
    version: raw.version,
    description: raw.description as string,
    prompt: raw.prompt as string,
    tools: raw.tools,
    maxSteps: raw.maxSteps as number,
    lessons: raw.lessons,
  };
}

/** Built once per session and never changed, so the provider can cache it. No dates or counters. */
export function harnessPrompt(h: Harness, cwd: string): string {
  let prompt = h.prompt;
  if (h.lessons.length) prompt += `\nLessons:\n${h.lessons.map((l, i) => `${i + 1}. ${l}`).join("\n")}`;
  prompt += `\nWorkspace: ${cwd}\nOperating system: ${process.platform}`;
  const rules = join(cwd, "AGENTS.md");
  if (existsSync(rules)) prompt += `\n\nProject instructions from AGENTS.md:\n${readFileSync(rules, "utf8")}`;
  return prompt;
}
