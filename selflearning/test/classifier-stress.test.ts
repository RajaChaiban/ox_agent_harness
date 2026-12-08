import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../ox-ts/src/config";
import type { ChatFn } from "../../ox-ts/src/llm";
import { STRESS_CASES, runStress } from "../bench/classifier-stress";
import { buildItems } from "../bench/items";
import { loadHarnesses } from "../bench/job";
import { seedData, seedWorld } from "../gtm/world";

const root = mkdtempSync(join(tmpdir(), "gtm-stress-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cfg: Config = { baseUrl: "http://unused", model: "scripted", keySource: "test", mode: "full-access" };
const harnesses = Object.values(loadHarnesses().small);

describe("classifier stress cases", () => {
  test("twenty fixed texts: four per small harness and four for none", () => {
    expect(STRESS_CASES.length).toBe(20);
    expect(new Set(STRESS_CASES.map((c) => c.id)).size).toBe(20);
    expect(new Set(STRESS_CASES.map((c) => c.text)).size).toBe(20);
    for (const expected of ["triage", "first_touch", "follow_up", "report", "other"]) {
      expect(STRESS_CASES.filter((c) => c.expected === expected).length).toBe(4);
    }
  });

  test("the wording is unusual: no harness name, none of the cycle's own phrases, no lead from either world", () => {
    seedWorld(join(root, "w"));
    const usual = ["which kind of reply is this", "is a new lead we have not written to", "has not answered our first email", "today's report of the leads"];
    const leads = [...seedData("train").leads, ...seedData("holdout").leads];
    for (const c of STRESS_CASES) {
      const text = c.text.toLowerCase();
      for (const word of ["triage", "first_touch", "first touch", "follow_up", "follow-up", "follow up", "report", ...usual]) expect(text).not.toContain(word);
      for (const lead of leads) {
        expect(text).not.toContain(lead.company.toLowerCase());
        expect(text).not.toContain(lead.name.toLowerCase());
      }
    }
    expect(buildItems(join(root, "w")).some((i) => STRESS_CASES.some((c) => c.text === i.prompt))).toBe(false);
  });
});

describe("runStress", () => {
  test("one classifier call per case, twenty rows on disk, and the accuracy", async () => {
    const out = join(root, "run");
    seedWorld(out); // any existing folder will do
    let calls = 0;
    // Answers with the right name for the first twelve cases, then always "report".
    const chat: ChatFn = async (_cfg, messages, tools) => {
      expect(tools).toEqual([]);
      const text = String((messages as any[])[1].content);
      const index = STRESS_CASES.findIndex((c) => c.text === text);
      calls += 1;
      return { text: index < 12 ? STRESS_CASES[index].expected : "report", calls: [], usage: { input: 150, output: 2, cached: 0 }, apiMs: 10 };
    };
    const lines: string[] = [];
    const result = await runStress(chat, cfg, harnesses, out, (l) => lines.push(l));
    expect(calls).toBe(20);
    expect(result).toMatchObject({ total: 20, correct: 16, accuracyPct: 80 });
    const rows = readFileSync(join(out, "classifier-stress.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(rows).toEqual(result.rows);
    expect(rows.length).toBe(20);
    expect(rows[0]).toMatchObject({ id: "triage-1", expected: "triage", label: "triage", correct: true, input: 150, output: 2, apiMs: 10 });
    expect(rows[19]).toMatchObject({ id: "other-4", expected: "other", label: "report", correct: false });
    expect(lines.length).toBe(20);
    expect(lines[19]).toBe("[stress] other-4 expected=other got=report WRONG");
  });

  test("a failed call is a wrong row and the test goes on", async () => {
    const out = join(root, "run2");
    seedWorld(out);
    let n = 0;
    const chat: ChatFn = async () => {
      if (++n === 3) throw new Error("engine fell over");
      return { text: "other", calls: [], usage: { input: 100, output: 1, cached: 0 } };
    };
    const result = await runStress(chat, cfg, harnesses, out);
    expect(result.rows.length).toBe(20);
    expect(result.rows[2]).toMatchObject({ label: "error", correct: false, error: "engine fell over" });
    expect(result.correct).toBe(4);
    expect(result.accuracyPct).toBe(20);
  });
});
