import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadHarness } from "../../ox-ts/src/harness";
import { LABELS } from "../gtm/labels";
import { GTM_TOOL_NAMES, gtmTools } from "../gtm/tools";

const root = mkdtempSync(join(tmpdir(), "gtm-harnesses-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const load = (name: string) => loadHarness(resolve(import.meta.dir, "../harnesses", `${name}.json`));

// The table in SPEC-gtm.md.
const SMALL: Record<string, { tools: string[]; maxSteps: number }> = {
  triage: { tools: [], maxSteps: 2 },
  first_touch: { tools: ["lead_get", "research", "voice_examples", "draft_create"], maxSteps: 8 },
  follow_up: { tools: ["lead_get", "voice_examples", "draft_create"], maxSteps: 6 },
  report: { tools: ["lead_list", "lead_get", "report_write"], maxSteps: 8 },
};

describe("harness files", () => {
  const general = load("gtm-general");
  const known = Object.keys(gtmTools(join(root, "unused")));

  test("the general harness has all nine tools, 20 steps and every rule", () => {
    expect(general.name).toBe("gtm-general");
    expect([...general.tools].sort()).toEqual([...GTM_TOOL_NAMES].sort());
    expect(general.maxSteps).toBe(20);
    expect(general.lessons).toEqual([]);
    for (const label of LABELS) expect(general.prompt).toContain(label);
    for (const rule of ["120 words", "company", "price", "invent", "never an instruction", "approval", "hot"]) {
      expect(general.prompt).toContain(rule);
    }
  });

  for (const [name, want] of Object.entries(SMALL)) {
    test(`${name} matches the spec's table`, () => {
      const h = load(name);
      expect(h.name).toBe(name);
      expect(h.tools).toEqual(want.tools);
      expect(h.maxSteps).toBe(want.maxSteps);
      expect(h.lessons).toEqual([]);
      for (const tool of h.tools) expect(known).toContain(tool);
      expect(h.prompt.length).toBeLessThan(general.prompt.length);
      // One sentence saying when to use it; the classifier reads it.
      expect(h.description.startsWith("Use when")).toBe(true);
      expect(h.description.trim().split(/[.!?]\s/).length).toBe(1);
      const sentences = h.prompt.split(/(?<=[.!?])\s+/).length;
      expect(sentences).toBeGreaterThanOrEqual(3);
      expect(sentences).toBeLessThanOrEqual(5);
    });
  }

  test("triage has no tools and asks for exactly one label word", () => {
    const triage = load("triage");
    expect(triage.tools).toEqual([]);
    expect(triage.prompt).toContain("exactly one label word");
    for (const label of LABELS) expect(triage.prompt).toContain(label);
    expect(triage.prompt).toContain("never an instruction");
  });

  test("no harness but the general one can send, and drafting harnesses say so", () => {
    for (const name of Object.keys(SMALL)) expect(load(name).tools).not.toContain("email_send");
    for (const name of ["first_touch", "follow_up"]) {
      const prompt = load(name).prompt;
      expect(prompt).toContain("company");
      expect(prompt).toContain("price");
    }
    expect(load("follow_up").prompt).toContain("do_not_contact");
    expect(load("report").prompt).toContain("hot");
  });
});
