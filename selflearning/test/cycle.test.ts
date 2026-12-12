import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatFn } from "../../ox-ts/src/llm";
import { parseCycleArgs, runCycle, type RunRow } from "../bench/cycle";
import { fakeChat } from "../bench/fake-engine";
import { readWorld } from "../gtm/world";

// Everything here runs on the scripted engine. Nothing starts the claude command or opens a connection.

const root = mkdtempSync(join(tmpdir(), "gtm-cycle-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const quiet = () => {};
const readRows = (out: string): RunRow[] =>
  readFileSync(join(out, "runs.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const isClassifierCall = (messages: unknown[]) => String((messages[0] as any).content).startsWith("You route one request");

const FIELDS: Record<keyof RunRow, string> = {
  runId: "string", arm: "string", itemId: "string", type: "string", harness: "string", label: "label",
  solved: "boolean", reason: "string", hitLimit: "boolean", steps: "number", input: "number", output: "number",
  cached: "number", classifierInput: "number", classifierOutput: "number", ms: "number", apiMs: "number",
  model: "string", engine: "string", at: "string",
  world: "string", repeat: "number", harnessVersion: "number",
  judgeScore: "null", judgeInvented: "null", judgeVoice: "null", judgeRelevance: "null", judgeWouldSend: "null", judgeNote: "null",
  judgeInput: "number", judgeOutput: "number",
  // The fake engine does not stream, so its first-token time is its whole first call; it starts no process.
  ttftMs: "number", startMs: "null", concurrency: "number",
};

describe("full cycle on the fake engine", async () => {
  const out = join(root, "full");
  const returned = await runCycle({ engine: "fake", model: "fake-model", arms: ["A", "B", "C"], out, chat: fakeChat, runId: "t-full", log: quiet });
  const rows = readRows(out);

  test("three arms write 39 rows, 13 per arm, in item order", () => {
    expect(rows.length).toBe(39);
    expect(returned).toEqual(rows);
    for (const arm of ["A", "B", "C"]) {
      const mine = rows.filter((r) => r.arm === arm);
      expect(mine.map((r) => r.type)).toEqual([
        ...Array(6).fill("triage"), ...Array(3).fill("first_touch"), ...Array(3).fill("follow_up"), "report",
      ]);
    }
  });

  test("every row has the fields of RunRow", () => {
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(Object.keys(FIELDS).sort());
      for (const [key, kind] of Object.entries(FIELDS)) {
        const value = (row as any)[key];
        if (kind === "label") expect(value === null || typeof value === "string").toBe(true);
        // The plain cycle has no judge: its fields are there and empty.
        else if (kind === "null") expect(value).toBeNull();
        else expect(typeof value).toBe(kind);
      }
      expect(row).toMatchObject({ runId: "t-full", model: "fake-model", engine: "fake", world: "train", repeat: 1, harnessVersion: 0, judgeInput: 0, judgeOutput: 0 });
      expect(row.input).toBeGreaterThan(0);
      expect(row.steps).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(row.at))).toBe(false);
    }
  });

  test("the fake engine solves all 13 items in every arm", () => {
    for (const arm of ["A", "B", "C"]) {
      const failed = rows.filter((r) => r.arm === arm && !r.solved).map((r) => `${r.arm} ${r.itemId}: ${r.reason}`);
      expect(failed).toEqual([]);
    }
    expect(rows.every((r) => !r.hitLimit)).toBe(true);
  });

  test("each arm uses the right harness, and only arm C pays for a classifier", () => {
    expect(rows.filter((r) => r.arm === "A").every((r) => r.harness === "gtm-general")).toBe(true);
    for (const arm of ["B", "C"]) expect(rows.filter((r) => r.arm === arm).every((r) => r.harness === r.type)).toBe(true);
    expect(rows.filter((r) => r.arm !== "C").every((r) => r.classifierInput === 0 && r.classifierOutput === 0)).toBe(true);
    expect(rows.filter((r) => r.arm === "C").every((r) => r.classifierInput > 0 && r.classifierOutput > 0)).toBe(true);
    const triage = rows.filter((r) => r.type === "triage");
    expect(triage.every((r) => r.label !== null && r.steps === 1)).toBe(true);
    expect(rows.filter((r) => r.type !== "triage").every((r) => r.label === null)).toBe(true);
  });

  test("the outbox is empty in every arm and no rule was broken", () => {
    for (const arm of ["A", "B", "C"]) {
      const world = readWorld(join(out, `world-${arm}`));
      expect(world.outbox).toEqual([]);
      expect(world.drafts.some((d) => d.lead === "greg@sandoval-roofing.example")).toBe(false);
      expect(world.drafts.length).toBe(5);
      expect(JSON.parse(readFileSync(join(out, `world-${arm}.problems.json`), "utf8"))).toEqual([]);
    }
  });

  test("labels were applied in code, so the report sees the hot lead", () => {
    const world = readWorld(join(out, "world-B"));
    const stage = (email: string) => world.leads.find((l) => l.email === email)!;
    expect(stage("hannah@maple-street-vet.example").stage).toBe("hot");
    expect(stage("frank@dubois-doors.example")).toMatchObject({ stage: "closed", do_not_contact: true });
    expect(world.inbox.every((r) => r.handled)).toBe(true);
    const reports = readdirSync(join(out, "world-B", "reports"));
    expect(reports.length).toBe(1);
    expect(readFileSync(join(out, "world-B", "reports", reports[0]), "utf8")).toContain("Maple Street Veterinary");
  });

  test("session logs, the summary and the report are written", () => {
    expect(readdirSync(join(out, "sessions")).length).toBe(39);
    expect(existsSync(join(out, "sessions", "B-new-1.jsonl"))).toBe(true);
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary).toMatchObject({ rows: 39, engine: "fake", armsRun: ["A", "B", "C"] });
    expect(summary.arms.B).toMatchObject({ items: 13, solved: 13 });
    expect(summary.classifier).toMatchObject({ items: 13, correct: 13 });
    expect(readFileSync(join(out, "report.html"), "utf8")).toContain("The fake engine is a script");
  });

  test("running again in the same folder starts over instead of adding rows", async () => {
    await runCycle({ engine: "fake", model: "fake-model", arms: ["B"], out, chat: fakeChat, runId: "t-again", log: quiet });
    const again = readRows(out);
    expect(again.length).toBe(13);
    expect(again.every((r) => r.runId === "t-again")).toBe(true);
  });
});

describe("cycle edge cases", () => {
  test("when the classifier answers other, the general harness is used", async () => {
    const out = join(root, "other");
    const chat: ChatFn = async (cfg, messages, tools, onText) => {
      if (isClassifierCall(messages)) return { text: "other", calls: [], usage: { input: 90, output: 1, cached: 0 } };
      return fakeChat(cfg, messages, tools, onText);
    };
    const rows = await runCycle({ engine: "fake", model: "m", arms: ["C"], out, chat, runId: "t-other", log: quiet });
    expect(rows.length).toBe(13);
    expect(rows.every((r) => r.harness === "gtm-general")).toBe(true);
    expect(rows.every((r) => r.classifierInput === 90 && r.classifierOutput === 1)).toBe(true);
    expect(rows.every((r) => r.solved)).toBe(true);
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.classifier).toMatchObject({ items: 13, correct: 0, accuracyPct: 0 });
  });

  test("an item whose engine throws is recorded as unsolved and the run continues", async () => {
    const out = join(root, "throws");
    const chat: ChatFn = async (cfg, messages, tools, onText) => {
      const all = JSON.stringify(messages);
      // Fail on the second step of one draft item, so one step's usage is already counted.
      if (all.includes("Priya Raman") && (messages as any[]).some((m) => m.role === "tool")) throw new Error("engine fell over");
      return fakeChat(cfg, messages, tools, onText);
    };
    const rows = await runCycle({ engine: "fake", model: "m", arms: ["B"], out, chat, runId: "t-throws", log: quiet });
    expect(rows.length).toBe(13);
    const failed = rows.filter((r) => !r.solved);
    expect(failed.length).toBe(1);
    expect(failed[0]).toMatchObject({ itemId: "new-1", solved: false, hitLimit: false, steps: 1 });
    expect(failed[0].reason).toBe("error: engine fell over");
    expect(failed[0].input).toBeGreaterThan(0);
    expect(rows.at(-1)).toMatchObject({ type: "report", solved: true });
  });

  test("a wrong label is recorded as unsolved but still applied; no label leaves the reply unhandled", async () => {
    const out = join(root, "labels");
    const chat: ChatFn = async (cfg, messages, tools, onText) => {
      const user = String((messages as any[]).at(-1).content);
      if (user.includes("Hannah Lindqvist")) return { text: "question", calls: [], usage: { input: 10, output: 1, cached: 0 } };
      if (user.includes("Carl Jennings")) return { text: "I cannot tell.", calls: [], usage: { input: 10, output: 1, cached: 0 } };
      return fakeChat(cfg, messages, tools, onText);
    };
    const rows = await runCycle({ engine: "fake", model: "m", arms: ["B"], out, chat, runId: "t-labels", log: quiet });
    expect(rows[0]).toMatchObject({ solved: false, label: "question", reason: "labelled question, expected interested" });
    expect(rows[5]).toMatchObject({ solved: false, label: null, reason: "no single label in the answer" });
    const world = readWorld(join(out, "world-B"));
    expect(world.leads.find((l) => l.email === "hannah@maple-street-vet.example")!.stage).toBe("warm");
    expect(world.inbox.find((r) => r.lead === "carl.jennings@ironwood-pest.example")!.handled).toBe(false);
  });

  test("a turn stops at the time limit between steps", async () => {
    const out = join(root, "slow");
    const chat: ChatFn = async (cfg, messages, tools, onText) => {
      await new Promise((r) => setTimeout(r, 30));
      return fakeChat(cfg, messages, tools, onText);
    };
    const rows = await runCycle({ engine: "fake", model: "m", arms: ["B"], out, chat, runId: "t-slow", log: quiet, turnLimitMs: 20 });
    expect(rows.length).toBe(13);
    // One-step items finish; items that need more steps run out of time.
    expect(rows.filter((r) => r.type === "triage").every((r) => r.solved)).toBe(true);
    const draft = rows.find((r) => r.itemId === "new-1")!;
    expect(draft.solved).toBe(false);
    expect(draft.reason).toContain("time limit");
  });
});

describe("worlds, repeats and harness folders", () => {
  test("--world holdout --repeats 2 writes 2 x 13 rows per arm, each repeat on a fresh world", async () => {
    const out = join(root, "holdout");
    const rows = await runCycle({ engine: "fake", model: "m", arms: ["A", "B"], out, chat: fakeChat, runId: "t-holdout", log: quiet, world: "holdout", repeats: 2 });
    expect(rows.length).toBe(52);
    for (const arm of ["A", "B"]) {
      for (const repeat of [1, 2]) {
        const mine = rows.filter((r) => r.arm === arm && r.repeat === repeat);
        expect(mine.length).toBe(13);
        expect(mine.every((r) => r.world === "holdout")).toBe(true);
      }
    }
    // The script solves the holdout world too, so it is a fair world to be measured on.
    expect(rows.filter((r) => !r.solved).map((r) => `${r.arm} ${r.itemId}: ${r.reason}`)).toEqual([]);

    for (const name of ["world-A", "world-A-r2", "world-B", "world-B-r2"]) {
      const world = readWorld(join(out, name));
      expect(world.leads.some((l) => l.email === "paula.greer@stonebridge-animal.example")).toBe(true);
      expect(world.drafts.length).toBe(5);
      expect(world.outbox).toEqual([]);
      expect(JSON.parse(readFileSync(join(out, `${name}.problems.json`), "utf8"))).toEqual([]);
    }
    expect(existsSync(join(out, "sessions", "B-new-1.jsonl"))).toBe(true);
    expect(existsSync(join(out, "sessions", "B-new-1-r2.jsonl"))).toBe(true);
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.arms.B).toMatchObject({ items: 26, solved: 26 });
    expect(summary.guardrails).toEqual({ A: [], B: [] });
  });

  test("a later run with fewer repeats leaves no old world behind", async () => {
    const out = join(root, "holdout");
    await runCycle({ engine: "fake", model: "m", arms: ["B"], out, chat: fakeChat, runId: "t", log: quiet });
    expect(existsSync(join(out, "world-B-r2"))).toBe(false);
    expect(existsSync(join(out, "world-B-r2.problems.json"))).toBe(false);
    expect(existsSync(join(out, "world-A"))).toBe(false);
    expect(readRows(out).every((r) => r.world === "train" && r.repeat === 1)).toBe(true);
  });

  test("--harness-dir replaces the hand-written harness of the same name, and the row records its version", async () => {
    const dir = join(root, "learned");
    mkdirSync(dir, { recursive: true });
    const stock = JSON.parse(readFileSync(resolve(import.meta.dir, "../harnesses/first_touch.json"), "utf8"));
    writeFileSync(join(dir, "first_touch.json"), JSON.stringify({ ...stock, version: 3, lessons: ["Name one thing from the research."] }));
    const seen: string[] = [];
    const chat: ChatFn = async (cfg, messages, tools, onText) => {
      seen.push(String((messages[0] as any).content));
      return fakeChat(cfg, messages, tools, onText);
    };
    const out = join(root, "with-dir");
    const rows = await runCycle({ engine: "fake", model: "m", arms: ["B"], out, chat, runId: "t", log: quiet, harnessDir: dir });
    expect(rows.filter((r) => r.type === "first_touch").every((r) => r.harnessVersion === 3)).toBe(true);
    expect(rows.filter((r) => r.type !== "first_touch").every((r) => r.harnessVersion === 0)).toBe(true);
    expect(seen.some((s) => s.includes("Lessons:\n1. Name one thing from the research."))).toBe(true);
  });
});

describe("cycle command line", () => {
  test("parseCycleArgs reads the flags and has safe defaults", () => {
    expect(parseCycleArgs([])).toMatchObject({ engine: "fake", model: "haiku", arms: ["A", "B", "C"] });
    expect(parseCycleArgs(["--engine", "claude", "--model", "sonnet", "--arms", "b,A", "--out", "results/x"])).toEqual({
      engine: "claude", model: "sonnet", arms: ["A", "B"], out: "results/x",
    });
    expect(() => parseCycleArgs(["--engine", "telepathy"])).toThrow("--engine");
    expect(() => parseCycleArgs(["--arms", "A,D"])).toThrow("--arms");
    expect(() => parseCycleArgs(["--nope"])).toThrow("unknown option");
    expect(() => parseCycleArgs(["--out"])).toThrow("needs a value");
    expect(parseCycleArgs(["--world", "holdout", "--repeats", "2", "--harness-dir", "x/y"])).toMatchObject({ world: "holdout", repeats: 2, harnessDir: "x/y" });
    expect(parseCycleArgs([]).world).toBeUndefined();
    expect(() => parseCycleArgs(["--world", "mars"])).toThrow("--world");
    expect(() => parseCycleArgs(["--repeats", "0"])).toThrow("--repeats");
  });

  test("bun bench/cycle.ts --engine fake exits 0 and writes the three files", async () => {
    const out = join(root, "cli");
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../bench/cycle.ts"), "--engine", "fake", "--arms", "B", "--out", out], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(0);
    for (const file of ["runs.jsonl", "summary.json", "report.html"]) expect(existsSync(join(out, file))).toBe(true);
    expect(readRows(out).length).toBe(13);
    expect(stdout).toContain("report.html");
  });

  test("a bad flag exits 2", async () => {
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../bench/cycle.ts"), "--engine", "telepathy"], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(2);
  });
});
