import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCombinedReport, buildReport } from "../bench/report";

const root = mkdtempSync(join(tmpdir(), "gtm-report-speed-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const base = {
  label: null, hitLimit: false, classifierInput: 0, classifierOutput: 0, model: "haiku", world: "train", repeat: 1,
  type: "first_touch", harness: "first_touch", reason: "one waiting draft that passes the checks", cached: 0, apiMs: 1000,
};
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 12, 10, 0, seconds)).toISOString();

/** One job row. `start` is seconds after 10:00; times are in milliseconds. */
const job = (o: Record<string, unknown> & { start: number }) => {
  const { start, ...rest } = o;
  return { ...base, solved: true, steps: 2, input: 1000, output: 100, ttftMs: null, startMs: null, concurrency: 1, ...rest, at: at(start) };
};

function makeRun(name: string, rows: object[], problems: Record<string, string[]>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "runs.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  for (const [arm, list] of Object.entries(problems)) writeFileSync(join(dir, `world-${arm}.problems.json`), JSON.stringify(list));
  return dir;
}

const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ");
const numbers = (text: string) => text.match(/\d+(?:\.\d+)?/g) ?? [];

// Arm B on the old engine: three jobs in one cycle, 6, 7 and 8 seconds, back to back.
const OLD = [
  job({ runId: "old", arm: "B", engine: "claude", itemId: "new-1", start: 0, ms: 6000, ttftMs: 3000 }),
  job({ runId: "old", arm: "B", engine: "claude", itemId: "new-2", start: 6, ms: 7000, ttftMs: 3500 }),
  job({ runId: "old", arm: "B", engine: "claude", itemId: "new-3", start: 13, ms: 8000, ttftMs: 4000 }),
];
// Arms B and F on the session engine; F ran two jobs at once and failed one item.
const NEW = [
  job({ runId: "new", arm: "B", engine: "claude-session", itemId: "new-1", start: 0, ms: 4000, ttftMs: 1500, startMs: 900 }),
  job({ runId: "new", arm: "B", engine: "claude-session", itemId: "new-2", start: 4, ms: 5000, ttftMs: 1700, startMs: 1100 }),
  job({ runId: "new", arm: "B", engine: "claude-session", itemId: "new-3", start: 9, ms: 4500, ttftMs: 1600, startMs: 1000 }),
  job({ runId: "new", arm: "F", engine: "claude-session", itemId: "new-1", start: 20, ms: 3000, ttftMs: 1200, startMs: 800, concurrency: 2, steps: 1 }),
  job({ runId: "new", arm: "F", engine: "claude-session", itemId: "new-2", start: 20, ms: 2500, ttftMs: 1100, startMs: 850, concurrency: 2, steps: 1 }),
  job({ runId: "new", arm: "F", engine: "claude-session", itemId: "new-3", start: 23, ms: 2000, ttftMs: 1000, startMs: 950, concurrency: 2, steps: 1, solved: false, reason: "no new draft for this lead" }),
];

describe("speed in the report", () => {
  const dir = makeRun("one", NEW, { B: [], F: [] });
  const s = buildReport(dir);
  const html = readFileSync(join(dir, "report.html"), "utf8");

  test("each arm and engine gets solved, tokens, median and p90 wall, first token, process start, steps and cycle time", () => {
    expect(s.groups.map((g) => g.key)).toEqual(["B · claude-session", "F · claude-session · concurrency 2"]);
    expect(s.groups[0]).toMatchObject({
      arm: "B", engine: "claude-session", concurrency: 1, items: 3, solved: 3, tokensPerSolved: 1100, medianSteps: 2,
      medianWallSeconds: 4.5, p90WallSeconds: 5, medianTtftSeconds: 1.6, medianStartSeconds: 1, cycles: 1, medianCycleWallSeconds: 13.5,
    });
    // F: jobs side by side, 20 s to 25 s; one of three unsolved, so tokens per solved is 3300 / 2.
    expect(s.groups[1]).toMatchObject({
      arm: "F", items: 3, solved: 2, tokensPerSolved: 1650, medianSteps: 1, medianWallSeconds: 2.5, p90WallSeconds: 3,
      medianTtftSeconds: 1.1, medianStartSeconds: 0.9, cycles: 1, medianCycleWallSeconds: 5,
    });
  });

  test("the result says plainly whether F is faster than B and whether its solved count dropped", () => {
    expect(s.speed).toEqual([
      "Arm F (claude-session, concurrency 2) is faster than arm B (claude-session): a median 2.5 s per job against 4.5 s, and 5 s against 13.5 s for a whole cycle.",
      "Arm F (claude-session, concurrency 2) solved 2 of 3 items and arm B (claude-session) 3 of 3, so the solved count dropped.",
    ]);
    for (const line of s.speed) expect(s.result).toContain(line);
  });

  test("the page shows the speed columns and explains the measures, with every number from summary.json", () => {
    for (const head of ["p90 wall seconds", "Median seconds to first token", "Median process start seconds", "Median whole-cycle wall seconds"]) {
      expect(html).toContain(head);
    }
    expect(html).toContain("<strong>Arm F</strong>");
    expect(html).toContain("engine claude-session · concurrency 2");
    expect(html).toContain("arm B on claude-session and arm F on claude-session · concurrency 2");
    expect(html).toContain("its time to first token is the whole first call");
    expect(html).toContain('class="bar bar-F"');
    expect(html).toContain("<dt>Arm F</dt>");
    const known = new Set(numbers(readFileSync(join(dir, "summary.json"), "utf8")));
    for (const n of numbers(visible(html))) expect(known.has(n) ? n : `${n} is not in summary.json`).toBe(n);
  });

  test("an engine that does not measure a time shows n/a, not a number", () => {
    const native = makeRun("native", [job({ runId: "n", arm: "N", engine: "claude-code", itemId: "new-1", start: 0, ms: 9000 })], { N: [] });
    const summary = buildReport(native);
    expect(summary.groups[0]).toMatchObject({ medianTtftSeconds: null, medianStartSeconds: null });
    expect(readFileSync(join(native, "report.html"), "utf8")).toContain("<td>n/a</td>");
  });
});

describe("one report from several run folders", () => {
  const a = makeRun("old-engine", [...OLD, job({ runId: "old", arm: "N", engine: "claude-code", itemId: "new-1", start: 30, ms: 12000 })], { B: [], N: [] });
  const b = makeRun("new-engine", NEW, { B: ["outbox: an email was sent to x@y.example (draft d1)"], F: [] });
  const out = join(root, "combined");
  const s = buildCombinedReport([a, b], out);

  test("rows of both folders are grouped by arm and engine", () => {
    expect(s.rows).toBe(10);
    expect(s.sources).toEqual([resolve(a), resolve(b)]);
    expect(s.groups.map((g) => g.key)).toEqual(["B · claude", "B · claude-session", "F · claude-session · concurrency 2", "N · claude-code"]);
    expect(s.groups[0]).toMatchObject({ medianWallSeconds: 7, p90WallSeconds: 8, medianTtftSeconds: 3.5, medianStartSeconds: null, medianCycleWallSeconds: 21 });
    expect(s.runId).toBe("old + new");
    expect(s.engine).toBe("claude + claude-code + claude-session");
    expect(s.result[0]).toContain("arm B on claude solved 3 of 3 items");
    expect(s.result[0]).toContain("arm B on claude-session solved 3 of 3 items");
  });

  test("F is compared with B on each engine and with N", () => {
    expect(s.speed.some((l) => l.includes("is faster than arm B (claude):"))).toBe(true);
    expect(s.speed.some((l) => l.includes("is faster than arm B (claude-session):"))).toBe(true);
    expect(s.speed.some((l) => l.startsWith("Against arm N (claude-code)") && l.includes("solved 2 of 3 against 1 of 1") && l.includes("F is as fast or faster but solves fewer"))).toBe(true);
  });

  test("guardrails and session logs name the folder they came from; the run folders are not changed", () => {
    expect(s.guardrails.B).toEqual(["new-engine: outbox: an email was sent to x@y.example (draft d1)"]);
    expect(s.guardrails.N).toEqual([]);
    expect(s.failures.map((f) => f.session)).toEqual(["new-engine/sessions/F-new-3.jsonl"]);
    expect(existsSync(join(out, "report.html"))).toBe(true);
    expect(existsSync(join(a, "summary.json"))).toBe(false);
    const html = readFileSync(join(out, "report.html"), "utf8");
    expect(html).toContain("This report combines old-engine and new-engine");
    const known = new Set(numbers(readFileSync(join(out, "summary.json"), "utf8")));
    for (const n of numbers(visible(html))) expect(known.has(n) ? n : `${n} is not in summary.json`).toBe(n);
  });

  test("bun bench/report.ts --from a,b --out c writes the combined report", async () => {
    const cli = join(root, "combined-cli");
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../bench/report.ts"), "--from", `${a},${b}`, "--out", cli], { stdout: "pipe", stderr: "pipe" });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited, new Response(proc.stderr).text()]);
    expect(code).toBe(0);
    expect(stdout).toContain("report.html");
    expect(JSON.parse(readFileSync(join(cli, "summary.json"), "utf8")).rows).toBe(10);
    const bad = Bun.spawn(["bun", resolve(import.meta.dir, "../bench/report.ts"), "--from", a], { stdout: "pipe", stderr: "pipe" });
    expect(await bad.exited).toBe(1);
  });
});

describe("the method states the real number of cycles", () => {
  /** Arms B and F, one row each per repeat, on the session engine. */
  const repeats = (runId: string, arms: string[], n: number) =>
    arms.flatMap((arm) =>
      Array.from({ length: n }, (_, i) =>
        job({ runId, arm, engine: "claude-session", itemId: "new-1", repeat: i + 1, start: i * 10, ms: 4000 }),
      ),
    );
  const method = (html: string) => visible(html.slice(html.indexOf("<h2>Method</h2>"))).replace(/\s+/g, " ");

  test("a combined report of three repeats says each arm ran 3 cycles, not once", () => {
    const three = makeRun("three-repeats", repeats("r3", ["B", "F"], 3), { B: [], F: [] });
    const out = join(root, "combined-three");
    const s = buildCombinedReport([three], out);
    expect(s.cyclesPerArm).toEqual({ B: 3, F: 3 });
    const text = method(readFileSync(join(out, "report.html"), "utf8"));
    expect(text).toContain("Each arm ran 3 cycles, each cycle on a freshly seeded world");
    expect(text).not.toContain("ran once");
  });

  test("arms with different counts are named one by one, over every run folder", () => {
    const first = makeRun("rep-first", repeats("a", ["B", "F"], 3), { B: [], F: [] });
    const second = makeRun("rep-second", repeats("b", ["F"], 1), { F: [] });
    const out = join(root, "combined-uneven");
    const s = buildCombinedReport([first, second], out);
    expect(s.cyclesPerArm).toEqual({ B: 3, F: 4 });
    const html = readFileSync(join(out, "report.html"), "utf8");
    expect(method(html)).toContain("Arm B ran 3 cycles and arm F ran 4 cycles, each cycle on a freshly seeded world");
    const known = new Set(numbers(readFileSync(join(out, "summary.json"), "utf8")));
    for (const n of numbers(visible(html))) expect(known.has(n) ? n : `${n} is not in summary.json`).toBe(n);
  });

  test("a single cycle says 1 cycle", () => {
    const one = makeRun("one-cycle", repeats("o", ["B"], 1), { B: [] });
    buildReport(one);
    expect(method(readFileSync(join(one, "report.html"), "utf8"))).toContain("Arm B ran 1 cycle, each cycle");
  });
});
