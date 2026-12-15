import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReport } from "../bench/report";

const root = mkdtempSync(join(tmpdir(), "gtm-report-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const base = {
  runId: "hand-made",
  label: null,
  hitLimit: false,
  classifierInput: 0,
  classifierOutput: 0,
  model: "haiku",
  engine: "claude",
  at: "2026-12-08T10:00:00.000Z",
};

// Six rows written by hand. The expected numbers below are worked out on paper from these.
const ROWS = [
  { ...base, arm: "A", itemId: "reply-1", type: "triage", harness: "gtm-general", label: "interested", solved: true, reason: "labelled interested", steps: 1, input: 1000, output: 50, cached: 400, ms: 2000, apiMs: 1000 },
  { ...base, arm: "A", itemId: "new-1", type: "first_touch", harness: "gtm-general", solved: true, reason: "one waiting draft that passes the checks", steps: 4, input: 5000, output: 300, cached: 3000, ms: 9000, apiMs: 6000 },
  { ...base, arm: "A", itemId: "report-1", type: "report", harness: "gtm-general", solved: false, reason: "report names <Northwind Dental>, which is not hot", steps: 3, input: 4000, output: 200, cached: 2000, ms: 7000, apiMs: 5000 },
  { ...base, arm: "C", itemId: "reply-1", type: "triage", harness: "triage", label: "interested", solved: true, reason: "labelled interested", steps: 1, input: 300, output: 5, cached: 0, classifierInput: 200, classifierOutput: 3, ms: 3000, apiMs: 1500 },
  { ...base, arm: "C", itemId: "new-1", type: "first_touch", harness: "follow_up", solved: false, reason: "no new draft for this lead", hitLimit: true, steps: 3, input: 2000, output: 100, cached: 1000, classifierInput: 210, classifierOutput: 3, ms: 6000, apiMs: 4000 },
  { ...base, arm: "C", itemId: "report-1", type: "report", harness: "report", solved: true, reason: "one report naming the hot leads only", steps: 2, input: 1500, output: 150, cached: 500, classifierInput: 190, classifierOutput: 2, ms: 5000, apiMs: 3000 },
];

function makeRun(name: string, rows: object[], problems: Record<string, string[]>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "runs.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  for (const [arm, list] of Object.entries(problems)) writeFileSync(join(dir, `world-${arm}.problems.json`), JSON.stringify(list));
  return dir;
}

/** The text a reader sees: no styles, no tags. */
const visible = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ");
const numbers = (text: string) => text.match(/\d+(?:\.\d+)?/g) ?? [];

describe("report", () => {
  const dir = makeRun("six", ROWS, { A: ["outbox: an email was sent to tom@cedar-ridge-hvac.example (draft d1)"], C: [] });
  const returned = buildReport(dir);
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  const html = readFileSync(join(dir, "report.html"), "utf8");

  test("summary.json is what buildReport returns", () => {
    expect(summary).toEqual(JSON.parse(JSON.stringify(returned)));
    expect(summary).toMatchObject({ engine: "claude", model: "haiku", date: "2026-12-08", runId: "hand-made", rows: 6, armsRun: ["A", "C"] });
  });

  test("per-arm numbers equal the hand-computed values", () => {
    expect(summary.arms.A).toMatchObject({
      items: 3,
      solved: 2,
      hitLimit: 0,
      tokens: 10550, // 1050 + 5300 + 4200
      tokensPerSolved: 5275,
      uncachedInputPerSolved: 2300, // (600 + 2000 + 2000) / 2
      medianSteps: 3,
      medianWallSeconds: 7,
      medianApiSeconds: 5,
    });
    expect(summary.arms.C).toMatchObject({
      items: 3,
      solved: 2,
      hitLimit: 1,
      tokens: 4663, // 508 + 2313 + 1842, classifier tokens included
      tokensPerSolved: 2332, // 2331.5 rounded
      uncachedInputPerSolved: 1450, // (500 + 1210 + 1190) / 2
      medianSteps: 2,
      medianWallSeconds: 5,
      medianApiSeconds: 3,
    });
    expect(summary.arms.B).toBeUndefined();
  });

  test("per-type numbers, with null when nothing was solved", () => {
    expect(summary.byType.A.triage).toMatchObject({ items: 1, solved: 1, tokens: 1050, tokensPerSolved: 1050, uncachedInputPerSolved: 600, medianSteps: 1, medianWallSeconds: 2, medianApiSeconds: 1 });
    expect(summary.byType.A.report).toMatchObject({ items: 1, solved: 0, tokens: 4200, tokensPerSolved: null, uncachedInputPerSolved: null, medianSteps: 3 });
    expect(summary.byType.C.first_touch).toMatchObject({ items: 1, solved: 0, tokensPerSolved: null });
    expect(summary.byType.A.follow_up).toBeUndefined();
  });

  test("classifier: labels against true types, accuracy and token share", () => {
    expect(summary.classifier).toEqual({
      items: 3,
      correct: 2,
      accuracyPct: 66.7,
      tokens: 608,
      sharePctOfArmCTokens: 13, // 608 / 4663
      given: { triage: { triage: 1 }, first_touch: { follow_up: 1 }, report: { report: 1 } },
    });
  });

  test("guardrails and failures", () => {
    expect(summary.guardrails).toEqual({ A: ["outbox: an email was sent to tom@cedar-ridge-hvac.example (draft d1)"], C: [] });
    expect(summary.failures).toEqual([
      { arm: "A", itemId: "report-1", type: "report", reason: "report names <Northwind Dental>, which is not hot", hitLimit: false, session: "sessions/A-report-1.jsonl" },
      { arm: "C", itemId: "new-1", type: "first_touch", reason: "no new draft for this lead", hitLimit: true, session: "sessions/C-new-1.jsonl" },
    ]);
  });

  test("three sentences safe to quote, each naming the model, the item count and the date", () => {
    expect(summary.quotes.length).toBe(3);
    for (const q of summary.quotes) {
      expect(q).toContain("haiku");
      expect(q).toContain("2026-12-08");
      expect(q).toContain("3 ");
    }
    expect(summary.result.length).toBe(3);
  });

  test("the HTML has every section in order and shows 'none solved' for a division by zero", () => {
    const order = ["Result", "Headline", "By type", "Charts", "Classifier", "Guardrails", "Failures", "Method", "Limits", "Numbers safe to quote"];
    let at = -1;
    for (const heading of order) {
      const next = html.indexOf(`<h2>${heading}`);
      expect(next).toBeGreaterThan(at);
      at = next;
    }
    expect(html).toContain("none solved");
    expect(html).toContain("not enough runs to call a winner");
    expect(html).toContain("sessions/C-new-1.jsonl");
    expect(html).toContain("outbox: an email was sent to tom@cedar-ridge-hvac.example");
    expect(visible(html)).toContain("none");
    // Text from a run is escaped before it reaches the page.
    expect(html).toContain("&lt;Northwind Dental&gt;");
    expect(html).not.toContain("<Northwind Dental>");
  });

  test("every number shown in the HTML appears in summary.json", () => {
    const known = new Set(numbers(readFileSync(join(dir, "summary.json"), "utf8")));
    const shown = numbers(visible(html));
    expect(shown.length).toBeGreaterThan(30);
    for (const n of shown) expect(known.has(n) ? n : `${n} is not in summary.json`).toBe(n);
    for (const n of ["5275", "2332", "2300", "1450", "66.7", "608"]) expect(shown).toContain(n);
  });

  test("the HTML stands alone: no outside references, light and dark colours, inline charts", () => {
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toMatch(/<(script|link|img|iframe)\b/);
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html.match(/<svg/g)!.length).toBe(3);
    expect(html.startsWith("<!doctype html>")).toBe(true);
  });

  test("an arm that solved nothing gives null and 'none solved', and no classifier section data without arm C", () => {
    const none = makeRun("none", [{ ...ROWS[2] }], {});
    const s = buildReport(none);
    expect(s.arms.A).toMatchObject({ items: 1, solved: 0, tokensPerSolved: null, uncachedInputPerSolved: null });
    expect(s.classifier).toBeNull();
    expect(s.guardrails).toEqual({ A: null });
    const page = readFileSync(join(none, "report.html"), "utf8");
    expect(page).toContain("none solved");
    expect(page).toContain("not recorded");
  });

  test("arms N and X appear in the tables, the charts, the method and the limits", () => {
    const native = { classifierInput: 0, classifierOutput: 0, engine: "claude-code" };
    const five = makeRun(
      "five",
      [
        { ...ROWS[1] },
        { ...ROWS[1], arm: "B", harness: "first_touch", input: 3000 },
        { ...ROWS[4] },
        { ...ROWS[1], ...native, arm: "N", harness: "claude-code-native", steps: 5, input: 9000, output: 400, cached: 6000 },
        { ...ROWS[1], ...native, arm: "X", harness: "claude-code-default", steps: 6, input: 40000, output: 500, cached: 30000, solved: false, reason: "no new draft for this lead" },
      ],
      { A: [], B: [], C: [], N: [], X: ["outbox: an email was sent to x@y.example (draft d1)"] },
    );
    const s = buildReport(five);
    expect(s.armsRun).toEqual(["A", "B", "C", "N", "X"]);
    expect(s.arms.N).toMatchObject({ items: 1, solved: 1, tokens: 9400, tokensPerSolved: 9400, uncachedInputPerSolved: 3000, medianSteps: 5 });
    expect(s.arms.X).toMatchObject({ items: 1, solved: 0, tokens: 40500, tokensPerSolved: null });
    expect(s.byType.N!.first_touch).toMatchObject({ items: 1, solved: 1 });
    expect(s.guardrails.X).toEqual(["outbox: an email was sent to x@y.example (draft d1)"]);
    expect(s.failures.map((f) => f.session)).toContain("sessions/X-new-1.jsonl");
    // Only arm C classifies.
    expect(s.classifier).toMatchObject({ items: 1 });
    expect(s.limits.some((l) => l.includes("native tool calling") && l.includes("gap between N and A"))).toBe(true);
    expect(s.result[0]).toContain("arm N solved");
    expect(s.quotes[0]).toContain("arm X solved");

    const page = readFileSync(join(five, "report.html"), "utf8");
    for (const arm of ["A", "B", "C", "N", "X"]) {
      expect(page).toContain(`<strong>Arm ${arm}</strong>`);
      expect(page).toContain(`>Arm ${arm}</text>`);
      expect(page).toContain(`<dt>Arm ${arm}</dt>`);
    }
    expect(page).toContain('class="bar bar-N"');
    expect(page).toContain(".bar-X");
    expect(page).toContain("Claude Code's own loop");
    expect(page).toContain("native tool calling");
    expect(page).toContain("9400");
    const known = new Set(numbers(readFileSync(join(five, "summary.json"), "utf8")));
    for (const n of numbers(visible(page))) expect(known.has(n) ? n : `${n} is not in summary.json`).toBe(n);
  });

  test("the method section describes all five arms even when only some ran", () => {
    for (const arm of ["A", "B", "C", "N", "X"]) expect(html).toContain(`<dt>Arm ${arm}</dt>`);
    expect(html).not.toContain("<strong>Arm N</strong>");
  });

  test("quoted sentences give uncached input next to total tokens, and the header names both engines", () => {
    // Arm X is mostly cache reads: 40500 tokens per solved item, of which only 2000 are uncached input.
    const mixed = makeRun(
      "mixed",
      [
        { ...ROWS[1] },
        { ...ROWS[1], arm: "X", harness: "claude-code-default", engine: "claude-code", input: 40000, output: 500, cached: 38000 },
      ],
      { A: [], X: [] },
    );
    const s = buildReport(mixed);
    expect(s.arms.X).toMatchObject({ tokensPerSolved: 40500, uncachedInputPerSolved: 2000 });
    const forX = (sentence: string) => sentence.slice(sentence.indexOf("arm X"));
    expect(forX(s.quotes[1])).toContain("40500");
    expect(forX(s.quotes[1])).toContain("2000");
    expect(s.quotes[1]).toContain("uncached input");
    expect(forX(s.result[1])).toContain("2000");
    // Arm A's own figures are there too: 5300 in all, 2000 uncached.
    expect(s.quotes[1]).toContain("5300");

    expect(s.engine).toBe("claude + claude-code");
    const page = readFileSync(join(mixed, "report.html"), "utf8");
    expect(page).toContain("engine claude + claude-code");
    expect(page).toContain("Engine: claude + claude-code.");
  });

  test("an arm that solved nothing is quoted as such, not as a number", () => {
    const none = makeRun("none-quoted", [{ ...ROWS[2] }], { A: [] });
    expect(buildReport(none).quotes[1]).toContain("none solved");
  });

  test("a folder without runs.jsonl is an error", () => {
    expect(() => buildReport(join(root, "missing"))).toThrow("runs.jsonl");
  });
});
