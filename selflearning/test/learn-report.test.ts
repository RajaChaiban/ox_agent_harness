import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLearnReport } from "../bench/learn-report";

const root = mkdtempSync(join(tmpdir(), "gtm-learn-report-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");

// Rows written by hand. The expected numbers in the tests are worked out on paper from these.
const row = (over: object) => ({
  runId: "hand", arm: "B", world: "holdout", repeat: 1, itemId: "new-1", type: "first_touch", harness: "first_touch", harnessVersion: 0,
  label: null, solved: true, reason: "ok", hitLimit: false, steps: 4, input: 900, output: 100, cached: 0, classifierInput: 0, classifierOutput: 0,
  ms: 1000, apiMs: 500, judgeScore: 3, judgeInvented: false, judgeVoice: 3, judgeRelevance: 3, judgeWouldSend: true, judgeNote: "", judgeInput: 5000, judgeOutput: 500,
  model: "haiku", engine: "claude", at: "2026-12-08T10:00:00.000Z", phase: "holdout", variant: "v0", round: 0, session: "sessions/x.jsonl",
  ...over,
});
const triage = { itemId: "reply-1", type: "triage", harness: "triage", judgeScore: null, judgeInvented: null, judgeInput: 0, judgeOutput: 0, input: 180, output: 20 };

const HOLDOUT = [
  // v0, repeat 1: 2 of 2 solved; judge 3; 1200 tokens. Repeat 2: 1 of 2 solved; judge 2, one invented; 1400 tokens.
  row({}),
  row({ ...triage }),
  row({ repeat: 2, judgeScore: 2, judgeInvented: true, input: 1100 }),
  row({ ...triage, repeat: 2, solved: false, reason: "labelled question, expected interested" }),
  // learned, repeat 1: 2 of 2; judge 4; 800 tokens. Repeat 2: 2 of 2; judge 5; 1000 tokens.
  row({ variant: "learned", harnessVersion: 1, judgeScore: 4, input: 500 }),
  row({ ...triage, variant: "learned" }),
  row({ variant: "learned", harnessVersion: 1, repeat: 2, judgeScore: 5, input: 700 }),
  row({ ...triage, variant: "learned", repeat: 2 }),
];

const LEARN_RUNS = [
  row({ phase: "learn", world: "train", variant: "baseline", round: 1, input: 9000, output: 1000, judgeInput: 4000, judgeOutput: 400 }),
  row({ phase: "learn", world: "train", variant: "candidate", round: 1, harnessVersion: 1, input: 7000, output: 1000, judgeInput: 4000, judgeOutput: 600 }),
];

const set = (over: object) => ({ jobs: 3, solved: 3, solvedRate: 1, judged: 3, invented: 0, meanJudge: 3, tokens: 30000, tokensPerSolved: 10000, judgeFailures: 0, ...over });
const ROUNDS = [
  { type: "first_touch", round: 1, fromVersion: 0, toVersion: 1, change: { action: "add", lesson: "Name one <thing> from the research." }, proposal: "add: Name one <thing> from the research.", before: set({}), after: set({ meanJudge: 4.33, tokensPerSolved: 8000 }), outcome: "accepted", reason: "mean judge score rose from 3 to 4.33", reviserInput: 2500, reviserOutput: 500, at: "2026-12-08T10:00:00.000Z" },
  { type: "first_touch", round: 2, fromVersion: 1, toVersion: 1, change: null, proposal: "", before: set({ meanJudge: 4.33 }), after: null, outcome: "skipped", reason: "reviser error: timed out", reviserInput: 0, reviserOutput: 0, at: "2026-12-08T10:05:00.000Z" },
];

const STRESS = [
  { id: "triage-1", text: "File it under whichever bucket.", expected: "triage", label: "triage", correct: true },
  { id: "report-1", text: "Who do I <personally> need to ring?", expected: "report", label: "other", correct: false },
  { id: "other-1", text: "Book me a flight.", expected: "other", label: "other", correct: true },
  { id: "other-2", text: "Wipe the record.", expected: "other", label: "error", correct: false },
];

const META = { runId: "hand", engine: "claude", model: "haiku", judgeModel: "sonnet", reviserModel: "sonnet", rounds: 2, repeats: 2, holdoutRepeats: 2, types: ["first_touch"], skippedLearning: false, date: "2026-12-08" };

function makeRun(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

describe("learning report", () => {
  const dir = makeRun("full", {
    "learn-meta.json": JSON.stringify(META),
    "learning.jsonl": jsonl(ROUNDS),
    "learn-runs.jsonl": jsonl(LEARN_RUNS),
    "holdout.jsonl": jsonl(HOLDOUT),
    "classifier-stress.jsonl": jsonl(STRESS),
    "holdout-problems.json": JSON.stringify({ "v0-rep1": [], "v0-rep2": ["draft d2 mentions northgate-partners.example"], "learned-rep1": [], "learned-rep2": [] }),
  });
  const returned = buildLearnReport(dir);
  const summary = JSON.parse(readFileSync(join(dir, "learning-summary.json"), "utf8"));
  const html = readFileSync(join(dir, "learning-report.html"), "utf8");

  test("learning-summary.json is what buildLearnReport returns", () => {
    expect(summary).toEqual(JSON.parse(JSON.stringify(returned)));
    expect(summary.meta).toEqual(META);
    expect(summary.rounds).toEqual(ROUNDS);
    expect(summary.finalVersions).toEqual({ triage: 0, first_touch: 1, follow_up: 0, report: 0 });
  });

  test("holdout figures over all repeats, with the lowest and highest repeat", () => {
    expect(summary.holdout.v0).toMatchObject({
      repeats: 2, jobs: 4, solved: 3, judged: 2,
      solvedPct: { value: 75, low: 50, high: 100 },
      meanJudge: { value: 2.5, low: 2, high: 3 },
      invented: { value: 1, low: 0, high: 1 },
      tokens: 2600, // 1000 + 200 + 1200 + 200
      tokensPerSolved: { value: 867, low: 600, high: 1400 }, // 2600 / 3; repeat 1: 1200 / 2; repeat 2: 1400 / 1
      tokensPerJob: 650,
      judgeTokens: 11000,
    });
    expect(summary.holdout.learned).toMatchObject({
      jobs: 4, solved: 4,
      solvedPct: { value: 100, low: 100, high: 100 },
      meanJudge: { value: 4.5, low: 4, high: 5 },
      invented: { value: 0, low: 0, high: 0 },
      tokens: 1800,
      tokensPerSolved: { value: 450, low: 400, high: 500 },
      tokensPerJob: 450,
      harnessVersions: { first_touch: 1, triage: 0 },
    });
  });

  test("holdout by job type; reply labels have no judge score", () => {
    expect(summary.holdoutByType.first_touch.learned).toMatchObject({ jobs: 2, meanJudge: { value: 4.5, low: 4, high: 5 }, tokensPerSolved: { value: 700, low: 600, high: 800 } });
    expect(summary.holdoutByType.triage.v0).toMatchObject({ jobs: 2, solved: 1, judged: 0, meanJudge: { value: null, low: null, high: null }, solvedPct: { value: 50, low: 0, high: 100 } });
    expect(Object.keys(summary.holdoutByType)).toEqual(["triage", "first_touch"]);
  });

  test("the cost of learning and the jobs needed to pay it back", () => {
    expect(summary.cost).toEqual({
      workerTokens: 18000, // 10000 + 8000
      judgeTokens: 9000, // 4400 + 4600
      reviserTokens: 3000,
      total: 30000,
      savingPerJob: 200, // 650 - 450
      paybackJobs: 150,
      payback: "150 jobs",
    });
  });

  test("classifier stress: accuracy, what was given, and the misses", () => {
    expect(summary.stress).toEqual({
      total: 4, correct: 2, accuracyPct: 50,
      given: { triage: { triage: 1 }, report: { other: 1 }, other: { other: 1, error: 1 } },
      wrong: [
        { id: "report-1", text: "Who do I <personally> need to ring?", expected: "report", label: "other" },
        { id: "other-2", text: "Wipe the record.", expected: "other", label: "error" },
      ],
    });
  });

  test("guardrails on holdout are passed through", () => {
    expect(summary.guardrails["v0-rep2"]).toEqual(["draft d2 mentions northgate-partners.example"]);
    expect(summary.guardrails["learned-rep1"]).toEqual([]);
  });

  test("the HTML has every part the spec asks for", () => {
    const order = ["Result", "Learning rounds", "Holdout: hand-written against learned", "Cost of learning", "Classifier stress test", "Guardrails on holdout", "Method", "Limits"];
    let at = -1;
    for (const heading of order) {
      const next = html.indexOf(`<h2>${heading}`);
      expect(next).toBeGreaterThan(at);
      at = next;
    }
    // Rounds: the proposed lesson, both score sets and the outcome.
    expect(html).toContain("add: Name one &lt;thing&gt; from the research.");
    expect(html).not.toContain("<thing>");
    expect(html).toContain(">accepted</strong>");
    expect(html).toContain("mean judge score rose from 3 to 4.33");
    expect(html).toContain("reviser error: timed out");
    expect(html).toContain("not run");
    // Holdout: each figure with its lowest and highest repeat.
    expect(html).toContain("75% <small>(50 to 100)</small>");
    expect(html).toContain("4.5 <small>(4 to 5)</small>");
    expect(html).toContain("867 <small>(600 to 1400)</small>");
    // Cost, stress, guardrails, limits.
    expect(html).toContain("Learning used 30000 tokens");
    expect(html).toContain("<strong>150 jobs</strong>");
    expect(html).toContain("Right harness for 2 of 4 (50%)");
    expect(html).toContain("Who do I &lt;personally&gt; need to ring?");
    expect(html).toContain("draft d2 mentions northgate-partners.example");
    expect(html).toContain("The judge is a model.");
    expect(html).toContain("worker haiku · judge sonnet · reviser sonnet");
  });

  test("the HTML stands alone", () => {
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toMatch(/<(script|link|img|iframe)\b/);
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html.startsWith("<!doctype html>")).toBe(true);
  });
});

describe("learning report edge cases", () => {
  test("when the learned harnesses do not use fewer tokens, the payback is never", () => {
    const dir = makeRun("never", {
      "learn-meta.json": JSON.stringify(META),
      "learning.jsonl": jsonl(ROUNDS),
      "learn-runs.jsonl": jsonl(LEARN_RUNS),
      "holdout.jsonl": jsonl([row({}), row({ variant: "learned", harnessVersion: 1, input: 1900 })]),
    });
    const s = buildLearnReport(dir);
    expect(s.cost).toMatchObject({ savingPerJob: -1000, paybackJobs: null, payback: "never" });
    const html = readFileSync(join(dir, "learning-report.html"), "utf8");
    expect(html).toContain("<strong>never</strong>");
    expect(s.result[2]).toContain("never");
    expect(s.stress).toBeNull();
    expect(s.guardrails).toBeNull();
    expect(html).toContain("The stress test did not run.");
    expect(html).toContain("not recorded");
  });

  test("an empty run folder still gives a report", () => {
    const dir = makeRun("empty", { "learning.jsonl": "", "holdout.jsonl": "" });
    const s = buildLearnReport(dir);
    expect(s.holdout).toBeNull();
    expect(s.rounds).toEqual([]);
    expect(s.cost).toMatchObject({ total: 0, savingPerJob: null, payback: "never" });
    expect(readFileSync(join(dir, "learning-report.html"), "utf8")).toContain("No learning rounds in this run.");
  });

  test("the fake engine is called out", () => {
    const dir = makeRun("fake", { "learn-meta.json": JSON.stringify({ ...META, engine: "fake" }), "learning.jsonl": "", "holdout.jsonl": jsonl(HOLDOUT) });
    buildLearnReport(dir);
    expect(readFileSync(join(dir, "learning-report.html"), "utf8")).toContain("The fake engine is a script, not a model.");
  });
});
