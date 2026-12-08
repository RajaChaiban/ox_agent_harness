import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERAL_HARNESS, harnessPrompt, loadHarness, type Harness } from "../src/harness";
import { TOOL_SPECS } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "ox-harness-"));
const workspace = join(root, "workspace");
mkdirSync(workspace, { recursive: true });
process.env.OX_HOME = join(root, "home");

afterAll(() => rmSync(root, { recursive: true, force: true }));

const sample: Harness = {
  name: "reader",
  version: 1,
  description: "Use for read-only questions.",
  prompt: "You only read files.",
  tools: ["read_file"],
  maxSteps: 3,
  lessons: [],
};

function harnessFile(name: string, value: unknown): string {
  const path = join(root, `${name}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

describe("harness files", () => {
  test("the general harness has the six built-in tools and 50 steps", () => {
    expect(GENERAL_HARNESS.tools).toEqual(TOOL_SPECS.map((t: any) => t.function.name));
    expect(GENERAL_HARNESS.tools.length).toBe(6);
    expect(GENERAL_HARNESS.maxSteps).toBe(50);
  });

  test("loadHarness reads a valid file", () => {
    expect(loadHarness(harnessFile("ok", sample))).toEqual(sample);
  });

  test("loadHarness names the bad field", () => {
    expect(() => loadHarness(harnessFile("bad-tools", { ...sample, tools: ["read_file", 3] }))).toThrow("tools");
    expect(() => loadHarness(harnessFile("bad-tools2", { ...sample, tools: "read_file" }))).toThrow("tools");
    expect(() => loadHarness(harnessFile("bad-steps", { ...sample, maxSteps: 0 }))).toThrow("maxSteps");
    expect(() => loadHarness(harnessFile("bad-steps2", { ...sample, maxSteps: 2.5 }))).toThrow("maxSteps");
    const { prompt: _dropped, ...noPrompt } = sample;
    expect(() => loadHarness(harnessFile("no-prompt", noPrompt))).toThrow("prompt");
    expect(() => loadHarness(join(root, "missing.json"))).toThrow("missing.json");
  });

  test("harnessPrompt numbers the lessons after the prompt, or leaves the heading out", () => {
    const withLessons = harnessPrompt({ ...sample, lessons: ["Check twice.", "Stay short."] }, workspace);
    expect(withLessons.startsWith("You only read files.\nLessons:\n1. Check twice.\n2. Stay short.\n")).toBe(true);
    expect(withLessons).toContain(`Workspace: ${workspace}`);
    expect(withLessons).toContain(`Operating system: ${process.platform}`);

    const without = harnessPrompt(sample, workspace);
    expect(without).not.toContain("Lessons:");
    expect(without.startsWith("You only read files.\nWorkspace: ")).toBe(true);
  });

  test("harnessPrompt is the same on two calls and includes AGENTS.md", () => {
    expect(harnessPrompt(sample, workspace)).toBe(harnessPrompt(sample, workspace));
    const withRules = join(root, "with-rules");
    mkdirSync(withRules);
    writeFileSync(join(withRules, "AGENTS.md"), "Always be kind.");
    expect(harnessPrompt(sample, withRules)).toContain("Project instructions from AGENTS.md:\nAlways be kind.");
  });
});
