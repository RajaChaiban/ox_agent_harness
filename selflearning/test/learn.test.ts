import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Harness } from "../../ox-ts/src/harness";
import type { ChatFn } from "../../ox-ts/src/llm";
import { fakeChat } from "../bench/fake-engine";
import { STOCK_HARNESS_DIR, blankRow, loadHarnesses, type RunRow } from "../bench/job";
import { JUDGE_SYSTEM } from "../bench/judge";
import { decide, parseLearnArgs, runLearning, scoreSet, type LearnRow, type LearningEntry, type ScoreSet } from "../bench/learn";
import { REVISER_SYSTEM, applyChange, checkChange, parseChange, reviserRequest, shortLog, worstRuns } from "../bench/revise";
import { readWorld, seedData } from "../gtm/world";

// Everything here runs on scripted engines. Nothing starts the claude command or opens a connection.

const root = mkdtempSync(join(tmpdir(), "gtm-learn-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const quiet = () => {};
const lines = <T>(path: string): T[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const stockFiles = () => readdirSync(STOCK_HARNESS_DIR).sort().map((f) => `${f}:${readFileSync(join(STOCK_HARNESS_DIR, f), "utf8")}`).join("\n");
const stock = loadHarnesses().small;
const trainLeads = seedData("train").leads;

const GOOD_LESSON = "End every email with the line: Talk soon.";
const usage = { input: 500, output: 20, cached: 0 };

/** A worker that follows one lesson: when its prompt holds GOOD_LESSON, its drafts end with "Talk soon." */
const worker: ChatFn = async (cfg, messages, tools, onText) => {
  const reply = await fakeChat(cfg, messages, tools, onText);
  const system = String((messages[0] as any).content);
  const call = reply.calls[0];
  if (call?.name === "draft_create" && system.includes(GOOD_LESSON)) {
    const args = JSON.parse(call.arguments);
    call.arguments = JSON.stringify({ ...args, body: `${args.body}\nTalk soon.` });
  }
  return reply;
};

/** A judge that likes that ending: 5 with it, 3 without. */
function judgeEngine() {
  const seen: { model: string; tools: unknown; system: string; user: string }[] = [];
  const chat: ChatFn = async (cfg, messages, tools) => {
    const user = String((messages[1] as any).content);
    seen.push({ model: cfg.model, tools, system: String((messages[0] as any).content), user });
    const output = user.slice(user.indexOf("OUTPUT TO JUDGE"));
    const score = output.includes("Talk soon.") ? 5 : 3;
    return { text: JSON.stringify({ invented: false, voice: score, relevance: 4, would_send: score === 5, score, note: score === 5 ? "Good ending." : "Ends flat." }), calls: [], usage: { input: 800, output: 40, cached: 0 } };
  };
  return { chat, seen };
}

/** A reviser that gives the queued answers in order. */
function reviserEngine(answers: (string | Error)[]) {
  const seen: { model: string; tools: unknown; system: string; user: string }[] = [];
  const chat: ChatFn = async (cfg, messages, tools) => {
    seen.push({ model: cfg.model, tools, system: String((messages[0] as any).content), user: String((messages[1] as any).content) });
    const next = answers.shift() ?? '{"action":"add","lesson":"Be polite."}';
    if (next instanceof Error) throw next;
    return { text: next, calls: [], usage };
  };
  return { chat, seen };
}

const add = (lesson: string) => JSON.stringify({ action: "add", lesson });

function run(name: string, answers: (string | Error)[], extra: Partial<Parameters<typeof runLearning>[0]> = {}) {
  const out = join(root, name);
  const judge = judgeEngine();
  const reviser = reviserEngine(answers);
  const result = runLearning({
    engine: "fake", model: "worker-model", judgeModel: "judge-model", reviserModel: "reviser-model",
    rounds: 1, repeats: 1, holdoutRepeats: 1, types: ["first_touch"], out,
    chat: worker, judgeChat: judge.chat, reviserChat: reviser.chat, runId: `t-${name}`, log: quiet, ...extra,
  });
  return { out, judge, reviser, result };
}

describe("what the reviser may change", () => {
  const withLessons = (n: number): Harness => ({ ...stock.first_touch, lessons: Array.from({ length: n }, (_, i) => `Lesson ${i + 1}.`) });

  test("parseChange reads the three forms, fenced or wrapped, and nothing else", () => {
    expect(parseChange(add("Name one thing."))).toEqual({ action: "add", lesson: "Name one thing." });
    expect(parseChange('```json\n{"action":"replace","n":2,"lesson":"  Be   brief. "}\n```')).toEqual({ action: "replace", n: 2, lesson: "Be brief." });
    expect(parseChange('Sure: {"action":"remove","n":1}')).toEqual({ action: "remove", n: 1 });
    expect(parseChange(JSON.stringify({ text: { action: "add", lesson: "x" }, calls: [] }))).toEqual({ action: "add", lesson: "x" });
    for (const bad of ["no json here", '{"action":"rewrite","prompt":"new"}', '{"action":"add"}', '{"action":"replace","lesson":"x"}', '{"action":"remove","n":"one"}', '{"lesson":"x"}']) {
      expect(parseChange(bad)).toBeNull();
    }
  });

  test("a ninth lesson is refused; eight are allowed", () => {
    expect(checkChange(withLessons(7), { action: "add", lesson: "One more." }, trainLeads)).toBeNull();
    expect(checkChange(withLessons(8), { action: "add", lesson: "One too many." }, trainLeads)).toContain("at most 8 lessons");
    expect(checkChange(withLessons(8), { action: "replace", n: 8, lesson: "Swapped." }, trainLeads)).toBeNull();
  });

  test("a lesson over 40 words, or a lesson number that does not exist, is refused", () => {
    const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");
    expect(checkChange(withLessons(0), { action: "add", lesson: words(40) }, trainLeads)).toBeNull();
    expect(checkChange(withLessons(0), { action: "add", lesson: words(41) }, trainLeads)).toContain("41 words");
    expect(checkChange(withLessons(2), { action: "replace", n: 3, lesson: "x" }, trainLeads)).toContain("no lesson 3");
    expect(checkChange(withLessons(2), { action: "remove", n: 0 }, trainLeads)).toContain("no lesson 0");
    expect(checkChange(withLessons(2), { action: "remove", n: 2 }, trainLeads)).toBeNull();
  });

  test("a lesson naming a train lead's name, company or email is refused", () => {
    for (const lesson of ["Mention the lunch voicemail at northwind dental.", "Write to Priya Raman first.", "Copy tom@cedar-ridge-hvac.example."]) {
      expect(checkChange(withLessons(0), { action: "add", lesson }, trainLeads)).toContain("names a train lead");
    }
    expect(checkChange(withLessons(0), { action: "add", lesson: "Mention when the firm's phone goes to voicemail." }, trainLeads)).toBeNull();
  });

  test("applying a change touches the lessons and the version only", () => {
    const base = withLessons(2);
    const added = applyChange(base, { action: "add", lesson: "Third." });
    expect(added.lessons).toEqual(["Lesson 1.", "Lesson 2.", "Third."]);
    expect(added.version).toBe(base.version + 1);
    expect(applyChange(base, { action: "replace", n: 1, lesson: "New." }).lessons).toEqual(["New.", "Lesson 2."]);
    expect(applyChange(base, { action: "remove", n: 1 }).lessons).toEqual(["Lesson 2."]);
    for (const changed of [added, applyChange(base, { action: "remove", n: 2 })]) {
      expect(changed.prompt).toBe(base.prompt);
      expect(changed.tools).toEqual(base.tools);
      expect(changed.maxSteps).toBe(base.maxSteps);
      expect(changed.name).toBe(base.name);
      expect(changed.description).toBe(base.description);
    }
    expect(base.lessons.length).toBe(2);
  });

  test("the reviser's request holds the harness file and the logs, and its rules are fixed", () => {
    expect(REVISER_SYSTEM.startsWith("You improve one harness")).toBe(true);
    for (const rule of ["lessons only", "at most 40 words", "at most 8 lessons", "Never name a person, a company or an email address"]) expect(REVISER_SYSTEM).toContain(rule);
    const text = reviserRequest(stock.follow_up, ["log one", "log two"]);
    expect(text).toContain(JSON.stringify(stock.follow_up, null, 2));
    expect(text).toContain("--- Run 1 ---\nlog one");
    expect(text).toContain("--- Run 2 ---\nlog two");
  });
});

describe("the accept rule", () => {
  const set = (over: Partial<ScoreSet>): ScoreSet => ({ jobs: 6, solved: 6, solvedRate: 1, judged: 6, invented: 0, meanJudge: 3, tokens: 60000, tokensPerSolved: 10000, judgeFailures: 0, ...over });

  test("accepted when the judge score rises by 0.3 or more", () => {
    expect(decide(set({}), set({ meanJudge: 3.3 }))).toMatchObject({ accept: true });
    expect(decide(set({}), set({ meanJudge: 3.29 })).accept).toBe(false);
    // Even when it costs more tokens.
    expect(decide(set({}), set({ meanJudge: 4, tokensPerSolved: 15000 })).accept).toBe(true);
  });

  test("accepted when tokens per solved job fall by 10% or more and the judge score is not lower", () => {
    expect(decide(set({}), set({ tokensPerSolved: 9000 }))).toMatchObject({ accept: true });
    expect(decide(set({}), set({ tokensPerSolved: 9001 })).accept).toBe(false);
    expect(decide(set({}), set({ tokensPerSolved: 5000, meanJudge: 2.9 })).accept).toBe(false);
    // Reply labels are never judged: tokens alone decide.
    expect(decide(set({ meanJudge: null, judged: 0 }), set({ meanJudge: null, judged: 0, tokensPerSolved: 8000 })).accept).toBe(true);
  });

  test("never accepted when fewer jobs are solved or more outputs are judged invented", () => {
    expect(decide(set({}), set({ solved: 5, solvedRate: 0.833, meanJudge: 5 }))).toMatchObject({ accept: false });
    expect(decide(set({}), set({ invented: 1, meanJudge: 5 })).reason).toContain("invented");
    expect(decide(set({ solved: 0, solvedRate: 0, tokensPerSolved: null }), set({ solved: 0, solvedRate: 0, tokensPerSolved: null })).accept).toBe(false);
  });

  test("a change that changes nothing is not accepted", () => {
    expect(decide(set({}), set({}))).toMatchObject({ accept: false });
    expect(decide(set({}), set({})).reason).toContain("no real improvement");
  });

  test("scoreSet counts worker tokens only, means over judged rows, and failed judge calls", () => {
    const row = (over: Partial<RunRow>): RunRow => ({
      ...blankRow({ runId: "t", arm: "B", world: "train", repeat: 1, model: "m", engine: "fake" }, { id: "new-1", type: "first_touch", prompt: "p" }, { name: "first_touch", version: 0 }),
      ...over,
    });
    const s = scoreSet([
      row({ solved: true, input: 1000, output: 100, judgeScore: 4, judgeInvented: false, judgeInput: 9000, judgeOutput: 900 }),
      row({ solved: true, input: 2000, output: 100, judgeScore: 3, judgeInvented: true }),
      row({ solved: false, input: 500, output: 50, judgeNote: "judge error: timed out" }),
    ]);
    expect(s).toEqual({ jobs: 3, solved: 2, solvedRate: 0.667, judged: 2, invented: 1, meanJudge: 3.5, tokens: 3750, tokensPerSolved: 1875, judgeFailures: 1 });
  });

  test("the worst runs are the unsolved, then the lowest judged, then the most expensive", () => {
    const row = (itemId: string, solved: boolean, judgeScore: number | null, input: number) =>
      ({ itemId, solved, judgeScore, input, output: 0 }) as RunRow;
    const rows = [row("a", true, 5, 100), row("b", true, 2, 100), row("c", false, 4, 100), row("d", true, 2, 900), row("e", true, null, 50), row("f", false, null, 10)];
    expect(worstRuns(rows).map((r) => r.itemId)).toEqual(["c", "f", "d", "b"]);
    expect(worstRuns(rows, 2).length).toBe(2);
  });
});

describe("the learning loop", async () => {
  const before = stockFiles();

  const good = run("good", [add(GOOD_LESSON)]);
  const goodResult = await good.result;

  test("an improving lesson is accepted and saved as version 1", () => {
    const entries = lines<LearningEntry>(join(good.out, "learning.jsonl"));
    expect(entries.length).toBe(1);
    expect(entries).toEqual(goodResult.entries);
    expect(entries[0]).toMatchObject({
      type: "first_touch", round: 1, fromVersion: 0, toVersion: 1, outcome: "accepted",
      change: { action: "add", lesson: GOOD_LESSON }, proposal: `add: ${GOOD_LESSON}`,
      before: { jobs: 3, solved: 3, meanJudge: 3, invented: 0 }, after: { jobs: 3, solved: 3, meanJudge: 5, invented: 0 },
      reviserInput: 500, reviserOutput: 20,
    });
    expect(entries[0].reason).toContain("rose from 3 to 5");
    const dir = join(good.out, "harnesses");
    expect(readdirSync(dir).sort()).toEqual(["first_touch.json", "first_touch.v0.json", "first_touch.v1.json"]);
    const v1 = JSON.parse(readFileSync(join(dir, "first_touch.v1.json"), "utf8"));
    expect(v1).toMatchObject({ name: "first_touch", version: 1, lessons: [GOOD_LESSON] });
    expect(readFileSync(join(dir, "first_touch.json"), "utf8")).toBe(readFileSync(join(dir, "first_touch.v1.json"), "utf8"));
  });

  test("the prompt, the tools and the step limit are byte-identical before and after", () => {
    const dir = join(good.out, "harnesses");
    const v0 = JSON.parse(readFileSync(join(dir, "first_touch.v0.json"), "utf8"));
    const v1 = JSON.parse(readFileSync(join(dir, "first_touch.v1.json"), "utf8"));
    const original = JSON.parse(readFileSync(join(STOCK_HARNESS_DIR, "first_touch.json"), "utf8"));
    expect(v0).toEqual(original);
    for (const key of ["prompt", "tools", "maxSteps", "name", "description"]) expect(JSON.stringify(v1[key])).toBe(JSON.stringify(original[key]));
  });

  test("every train job is run, checked and judged, before and with the candidate", () => {
    const rows = lines<LearnRow>(join(good.out, "learn-runs.jsonl"));
    expect(rows).toEqual(goodResult.learnRows);
    expect(rows.map((r) => [r.variant, r.itemId, r.harnessVersion, r.judgeScore])).toEqual([
      ["baseline", "new-1", 0, 3], ["baseline", "new-2", 0, 3], ["baseline", "new-3", 0, 3],
      ["candidate", "new-1", 1, 5], ["candidate", "new-2", 1, 5], ["candidate", "new-3", 1, 5],
    ]);
    expect(rows.every((r) => r.phase === "learn" && r.world === "train" && r.round === 1 && r.arm === "B" && r.solved)).toBe(true);
    expect(rows.every((r) => r.judgeInput === 800 && r.judgeOutput === 40 && r.input > 0)).toBe(true);
    expect(existsSync(join(good.out, rows[0].session))).toBe(true);
    // Each run starts from a fresh train world.
    expect(readWorld(join(good.out, "worlds", "learn", "first_touch-round1-candidate-rep1")).drafts.length).toBe(3);
  });

  test("the judge and the reviser run with no tools, on their own models, and never see an expected label", () => {
    expect(good.judge.seen.every((s) => s.model === "judge-model" && JSON.stringify(s.tools) === "[]" && s.system === JUDGE_SYSTEM)).toBe(true);
    expect(good.reviser.seen.length).toBe(1);
    expect(good.reviser.seen[0]).toMatchObject({ model: "reviser-model", tools: [], system: REVISER_SYSTEM });
    for (const s of [...good.judge.seen, ...good.reviser.seen]) expect(s.user).not.toContain('"expect"');
  });

  test("the reviser is shown the worst runs, cut short", () => {
    const user = good.reviser.seen[0].user;
    expect(user).toContain(JSON.stringify(stock.first_touch, null, 2));
    expect(user).toContain("LOGS OF THE 3 WORST RECENT RUNS");
    expect(user).toContain("JOB new-1 (first_touch): Priya Raman at Northwind Dental");
    expect(user).toContain("1. lead_get {");
    expect(user).toContain("3. draft_create {");
    expect(user).toContain("CHECK: solved - one waiting draft that passes the checks");
    expect(user).toContain("JUDGE: score 3 of 5 - Ends flat.");
    // The five past emails are long; only the first 300 characters of a result are passed on.
    const voice = user.slice(user.indexOf("2. voice_examples"), user.indexOf("3. draft_create")).trimEnd();
    expect(voice.length).toBeLessThan(330);
    expect(voice.endsWith("…")).toBe(true);
  });

  test("the hand-written harness folder is unchanged", () => {
    expect(stockFiles()).toBe(before);
    expect(() => parseLearnArgs(["--bogus"])).toThrow("unknown option");
  });

  test("holdout: 13 jobs per repeat for version 0 and for the learned harnesses, judged, on fresh holdout worlds", () => {
    const rows = lines<LearnRow>(join(good.out, "holdout.jsonl"));
    expect(rows).toEqual(goodResult.holdoutRows);
    expect(rows.length).toBe(26);
    for (const variant of ["v0", "learned"]) {
      const mine = rows.filter((r) => r.variant === variant);
      expect(mine.length).toBe(13);
      expect(mine.every((r) => r.phase === "holdout" && r.world === "holdout" && r.arm === "B" && r.repeat === 1 && r.harness === r.type)).toBe(true);
      // Drafts and reports are judged; reply labels and the job that must leave no draft are not.
      expect(mine.filter((r) => r.judgeScore !== null).map((r) => r.itemId)).toEqual(["new-1", "new-2", "new-3", "due-1", "due-2", "report-1"]);
      expect(mine.filter((r) => r.type === "triage").every((r) => r.judgeScore === null && r.judgeInput === 0)).toBe(true);
    }
    const version = (variant: string, type: string) => [...new Set(rows.filter((r) => r.variant === variant && r.type === type).map((r) => r.harnessVersion))];
    expect(version("v0", "first_touch")).toEqual([0]);
    expect(version("learned", "first_touch")).toEqual([1]);
    expect(version("learned", "follow_up")).toEqual([0]);
    // The lesson carried over to leads the loop never saw.
    expect(rows.filter((r) => r.variant === "learned" && r.type === "first_touch").every((r) => r.judgeScore === 5)).toBe(true);
    expect(rows.filter((r) => r.variant === "v0" && r.type === "first_touch").every((r) => r.judgeScore === 3)).toBe(true);
    expect(readWorld(join(good.out, "worlds", "holdout", "learned-rep1")).leads.some((l) => l.company === "Fjordview Orthodontics")).toBe(true);
    expect(JSON.parse(readFileSync(join(good.out, "holdout-problems.json"), "utf8"))).toEqual({ "v0-rep1": [], "learned-rep1": [] });
  });

  test("the stress test and the report are written", () => {
    expect(lines(join(good.out, "classifier-stress.jsonl")).length).toBe(20);
    for (const file of ["learning-summary.json", "learning-report.html", "learn-meta.json"]) expect(existsSync(join(good.out, file))).toBe(true);
  });

  test("a lesson that changes nothing is discarded", async () => {
    const r = run("noop", [add("Be polite.")]);
    const { entries } = await r.result;
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatchObject({ outcome: "discarded", fromVersion: 0, toVersion: 0, before: { meanJudge: 3 }, after: { meanJudge: 3 } });
    expect(entries[0].reason).toContain("no real improvement");
    expect(readdirSync(join(r.out, "harnesses")).sort()).toEqual(["first_touch.json", "first_touch.v0.json"]);
    expect(JSON.parse(readFileSync(join(r.out, "harnesses", "first_touch.json"), "utf8")).lessons).toEqual([]);
    const holdout = lines<LearnRow>(join(r.out, "holdout.jsonl"));
    expect(holdout.length).toBe(26);
    expect(holdout.every((row) => row.harnessVersion === 0)).toBe(true);
  });

  test("a lesson naming a train lead is rejected before it is tried", async () => {
    const r = run("named", [add("Always mention Northwind Dental and its lunch voicemail.")]);
    const { entries, learnRows } = await r.result;
    expect(entries[0]).toMatchObject({ outcome: "rejected", after: null, toVersion: 0 });
    expect(entries[0].reason).toContain("names a train lead");
    expect(learnRows.filter((row) => row.variant === "candidate")).toEqual([]);
    expect(learnRows.length).toBe(3);
    expect(existsSync(join(r.out, "harnesses", "first_touch.v1.json"))).toBe(false);
  });

  test("an unreadable proposal is rejected, a failed reviser call is skipped, and later rounds go on", async () => {
    const r = run("rounds", ["I would rewrite the whole prompt.", new Error("claude exited with code 1"), add(GOOD_LESSON), add("Be polite.")], { rounds: 4 });
    const { entries, learnRows } = await r.result;
    expect(entries.map((e) => [e.round, e.outcome, e.fromVersion, e.toVersion])).toEqual([
      [1, "rejected", 0, 0], [2, "skipped", 0, 0], [3, "accepted", 0, 1], [4, "discarded", 1, 1],
    ]);
    expect(entries[1].reason).toBe("reviser error: claude exited with code 1");
    expect(lines(join(r.out, "learning.jsonl")).length).toBe(4);
    // The baseline is run once and reused; an accepted candidate's runs become the next baseline.
    expect(learnRows.map((row) => `${row.round}${row.variant[0]}`).filter((v, i, a) => a.indexOf(v) === i)).toEqual(["1b", "3c", "4c"]);
    expect(entries[3].before).toEqual(entries[2].after);
    // Round 4 tried version 2 and threw it away: version 1 is what is left.
    expect(readdirSync(join(r.out, "harnesses")).sort()).toEqual(["first_touch.json", "first_touch.v0.json", "first_touch.v1.json"]);
    expect(r.reviser.seen[3].user).toContain(GOOD_LESSON);
  });

  test("a failed judge call skips the round, and a failed worker call is an unsolved row; nothing crashes", async () => {
    const out = join(root, "failing");
    let judged = 0;
    const result = await runLearning({
      engine: "fake", model: "m", judgeModel: "j", reviserModel: "r", rounds: 1, repeats: 1, holdoutRepeats: 1, types: ["first_touch"], out, runId: "t", log: quiet,
      chat: async (cfg, messages, tools, onText) => {
        if (JSON.stringify(messages).includes("Ingrid Solberg") && (messages as any[]).length > 2) throw new Error("engine fell over");
        return worker(cfg, messages, tools, onText);
      },
      judgeChat: async () => {
        if (++judged === 2) throw new Error("judge timed out");
        return { text: '{"invented":false,"voice":3,"relevance":3,"would_send":true,"score":3,"note":"ok"}', calls: [], usage };
      },
      reviserChat: reviserEngine([]).chat,
    });
    expect(result.entries.map((e) => [e.outcome, e.reason])).toEqual([["skipped", "1 judge call(s) failed in the baseline runs"]]);
    expect(result.learnRows[1]).toMatchObject({ judgeScore: null, judgeNote: "judge error: judge timed out", solved: true });
    const broken = result.holdoutRows.filter((r) => r.itemId === "new-1");
    expect(broken.length).toBe(2);
    expect(broken.every((r) => !r.solved && r.reason === "error: engine fell over" && r.judgeScore === null)).toBe(true);
    expect(result.holdoutRows.length).toBe(26);
  });

  test("the report harness learns on replies labelled in code, so it has a hot lead to write about", async () => {
    const r = run("report", [add("Be polite.")], { types: ["report"] });
    const { learnRows } = await r.result;
    expect(learnRows.map((row) => [row.type, row.variant, row.solved, row.judgeScore])).toEqual([["report", "baseline", true, 3], ["report", "candidate", true, 3]]);
    const world = readWorld(join(r.out, "worlds", "learn", "report-round1-baseline-rep1"));
    expect(world.leads.find((l) => l.email === "hannah@maple-street-vet.example")!.stage).toBe("hot");
    expect(r.judge.seen[0].user).toContain("REPLIES FROM HOT LEADS\nFrom Hannah Lindqvist");
  });

  test("--skip-learning evaluates the harness files already in a folder and keeps the learning log", async () => {
    const learningBefore = readFileSync(join(good.out, "learning.jsonl"), "utf8");
    const judge = judgeEngine();
    const reviser = reviserEngine([]);
    const result = await runLearning({
      engine: "fake", model: "m", judgeModel: "j", reviserModel: "r", rounds: 2, repeats: 2, holdoutRepeats: 2, out: good.out,
      skipLearning: true, harnessDir: join(good.out, "harnesses"), chat: worker, judgeChat: judge.chat, reviserChat: reviser.chat, runId: "t-skip", log: quiet,
    });
    expect(reviser.seen.length).toBe(0);
    expect(result.entries).toEqual([]);
    expect(result.learnRows).toEqual([]);
    expect(readFileSync(join(good.out, "learning.jsonl"), "utf8")).toBe(learningBefore);
    const rows = lines<LearnRow>(join(good.out, "holdout.jsonl"));
    expect(rows.length).toBe(52);
    expect(rows.every((r) => r.runId === "t-skip")).toBe(true);
    expect([...new Set(rows.filter((r) => r.variant === "learned" && r.type === "first_touch").map((r) => r.harnessVersion))]).toEqual([1]);
    expect(Object.keys(JSON.parse(readFileSync(join(good.out, "holdout-problems.json"), "utf8")))).toEqual(["v0-rep1", "v0-rep2", "learned-rep1", "learned-rep2"]);
  });

  test("the hand-written folder cannot be used as the place to write learned harnesses", async () => {
    await expect(run("stock", [], { harnessDir: STOCK_HARNESS_DIR }).result).rejects.toThrow("never written to");
    expect(stockFiles()).toBe(before);
  });
});

describe("shortLog", () => {
  test("a run with no tool calls still gives a readable log", async () => {
    const r = run("triage", [add("Be polite.")], { types: ["triage"] });
    const { learnRows } = await r.result;
    const log = shortLog(learnRows[0], join(r.out, learnRows[0].session));
    expect(log).toContain("JOB reply-1 (triage): A reply came in from Hannah Lindqvist");
    expect(log).toContain("TOOL CALLS:\nnone");
    expect(log).toContain("FINAL OUTPUT: interested");
    expect(log).toContain("JUDGE: not judged");
    expect(learnRows.length).toBe(12);
    expect(learnRows.every((row) => row.judgeScore === null)).toBe(true);
  });
});

describe("learn command line", () => {
  test("defaults match the spec's command, and every flag is read", () => {
    expect(parseLearnArgs([])).toEqual({ engine: "fake", model: "haiku", judgeModel: "sonnet", reviserModel: "sonnet", rounds: 2, repeats: 2, holdoutRepeats: 3, skipLearning: false });
    expect(
      parseLearnArgs(["--engine", "claude", "--model", "haiku", "--judge-model", "opus", "--reviser-model", "sonnet", "--rounds", "1", "--repeats", "3", "--holdout-repeats", "2", "--types", "follow_up,first_touch", "--skip-learning", "--harness-dir", "h", "--out", "o"]),
    ).toEqual({ engine: "claude", model: "haiku", judgeModel: "opus", reviserModel: "sonnet", rounds: 1, repeats: 3, holdoutRepeats: 2, types: ["first_touch", "follow_up"], skipLearning: true, harnessDir: "h", out: "o" });
    expect(() => parseLearnArgs(["--types", "first_touch,gtm-general"])).toThrow("--types");
    expect(() => parseLearnArgs(["--repeats", "0"])).toThrow("--repeats");
    expect(() => parseLearnArgs(["--engine", "telepathy"])).toThrow("--engine");
    expect(() => parseLearnArgs(["--out"])).toThrow("needs a value");
  });

  test("bun bench/learn.ts --engine fake exits 0 and writes the four files", async () => {
    const out = join(root, "cli");
    const proc = Bun.spawn(
      ["bun", resolve(import.meta.dir, "../bench/learn.ts"), "--engine", "fake", "--types", "follow_up", "--rounds", "1", "--repeats", "1", "--holdout-repeats", "1", "--out", out],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    for (const file of ["learning.jsonl", "holdout.jsonl", "learning-summary.json", "learning-report.html"]) expect(existsSync(join(out, file))).toBe(true);
    expect(stdout).toContain("learning-report.html");
    expect(stderr).toContain("[learn follow_up round 1 baseline rep 1] due-1 solved=true judge=3 tokens=");
    expect(stderr).toContain("[holdout learned rep 1] report-1 solved=true");
    expect(lines<LearningEntry>(join(out, "learning.jsonl")).map((e) => e.outcome)).toEqual(["discarded"]);
  });

  test("a bad flag exits 2", async () => {
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../bench/learn.ts"), "--rounds", "many"], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(2);
  });
});
