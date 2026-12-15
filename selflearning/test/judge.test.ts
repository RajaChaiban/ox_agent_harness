import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../ox-ts/src/config";
import type { ChatFn } from "../../ox-ts/src/llm";
import { buildItems } from "../bench/items";
import { blankRow } from "../bench/job";
import { JUDGE_SYSTEM, applyVerdict, judge, judgeRequest, parseVerdict } from "../bench/judge";
import { buildReport } from "../bench/report";
import { applyLabel } from "../gtm/labels";
import { readWorld, seedWorld } from "../gtm/world";

const root = mkdtempSync(join(tmpdir(), "gtm-judge-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = join(root, "world");
beforeEach(() => seedWorld(dir));

const cfg: Config = { baseUrl: "http://unused", model: "sonnet", keySource: "test", mode: "full-access" };
const GOOD = '{"invented": false, "voice": 4, "relevance": 5, "would_send": true, "score": 4, "note": "Close to the examples."}';
const want = { invented: false, voice: 4, relevance: 5, wouldSend: true, score: 4, note: "Close to the examples." };

function scripted(text: string | Error) {
  const seen: { cfg: Config; messages: any[]; tools: unknown }[] = [];
  const chat: ChatFn = async (c, messages, tools) => {
    seen.push({ cfg: c, messages: messages as any[], tools });
    if (text instanceof Error) throw text;
    return { text, calls: [], usage: { input: 900, output: 60, cached: 0 }, apiMs: 700 };
  };
  return { chat, seen };
}

describe("parseVerdict", () => {
  test("valid JSON", () => {
    expect(parseVerdict(GOOD)).toEqual(want);
  });

  test("fenced JSON, JSON with words around it, and JSON inside an engine's text envelope", () => {
    expect(parseVerdict("```json\n" + GOOD + "\n```")).toEqual(want);
    expect(parseVerdict(`Here is my verdict:\n${GOOD}\nThat is all.`)).toEqual(want);
    expect(parseVerdict(JSON.stringify({ text: GOOD, calls: [] }))).toEqual(want);
    expect(parseVerdict(JSON.stringify({ text: JSON.parse(GOOD), calls: [] }))).toEqual(want);
  });

  test("garbage, a missing score or a score off the scale gives null", () => {
    expect(parseVerdict("I liked it a lot.")).toBeNull();
    expect(parseVerdict("")).toBeNull();
    expect(parseVerdict("{not json}")).toBeNull();
    expect(parseVerdict('{"invented": false, "note": "no score"}')).toBeNull();
    expect(parseVerdict('{"invented": false, "score": 9}')).toBeNull();
    expect(parseVerdict('{"invented": false, "score": "high"}')).toBeNull();
  });

  test("a readable verdict with odd side fields keeps the score and blanks the rest", () => {
    expect(parseVerdict('{"invented": "maybe", "voice": 11, "would_send": "yes", "score": 2.5}')).toEqual({
      invented: null, voice: null, relevance: null, wouldSend: null, score: 2.5, note: "",
    });
  });
});

describe("the judge's request", () => {
  test("the system text never changes and defines invented", () => {
    expect(JUDGE_SYSTEM.startsWith("You are the judge")).toBe(true);
    expect(JUDGE_SYSTEM).toContain("states an event, customer, price or feature that the facts do not support");
    expect(JUDGE_SYSTEM).toContain('{"invented": boolean, "voice": 1-5, "relevance": 1-5, "would_send": boolean, "score": 1-5, "note": string}');
  });

  test("a draft is judged against the lead record, the site text and the five voice examples", () => {
    const item = buildItems(dir).find((i) => i.id === "new-1")!;
    const text = judgeRequest(dir, item, "Hi Priya, a short note.");
    expect(text).toContain(item.prompt);
    expect(text).toContain('"company": "Northwind Dental"');
    expect(text).toContain("four-chair practice");
    for (const sent of readWorld(dir).sent) expect(text).toContain(sent.body);
    expect(text).toContain("Hi Priya, a short note.");
    expect(text).toContain("No reply from this lead.");
    expect(text.indexOf("OUTPUT TO JUDGE")).toBeGreaterThan(text.indexOf("four-chair practice"));
    expect(text).not.toContain("expect");
    expect(judgeRequest(dir, item, "Hi Priya, a short note.")).toBe(text);
  });

  test("the reply body is included when that lead has written back, without the expected label", () => {
    const item = { ...buildItems(dir).find((i) => i.id === "new-1")!, leadEmail: "derek.chan@summit-electric.example" };
    const text = judgeRequest(dir, item, "x");
    expect(text).toContain("can your phone agent book a quote visit");
    expect(text).not.toContain('"expect"');
    expect(text).not.toContain('"handled"');
  });

  test("a report is judged against every lead's stage and the replies of the hot leads", () => {
    applyLabel(dir, "hannah@maple-street-vet.example", "interested");
    applyLabel(dir, "frank@dubois-doors.example", "unsubscribe");
    const item = buildItems(dir).find((i) => i.type === "report")!;
    const text = judgeRequest(dir, item, "# Hot leads\n\nMaple Street Veterinary");
    expect(text).toContain("Maple Street Veterinary | hannah@maple-street-vet.example | stage hot");
    expect(text).toContain("Dubois Garage Doors | frank@dubois-doors.example | stage closed | do-not-contact");
    expect(text.split("\n").filter((l) => l.includes("| stage ")).length).toBe(12);
    expect(text).toContain("We lost two clients last month");
    // Only hot leads' replies: the unsubscribe is not quoted.
    expect(text).not.toContain("Please take me off your list");
    expect(text).not.toContain("expect");
    expect(text).toContain("# Hot leads");
  });
});

describe("judge", () => {
  const item = () => buildItems(dir).find((i) => i.id === "new-1")!;

  test("one call with no tools, on the judge's own model, gives a verdict with its tokens", async () => {
    const { chat, seen } = scripted(GOOD);
    const verdict = await judge(chat, cfg, dir, item(), "Hi Priya.");
    expect(verdict).toEqual({ ...want, usage: { input: 900, output: 60, cached: 0 }, apiMs: 700, failed: false });
    expect(seen.length).toBe(1);
    expect(seen[0].tools).toEqual([]);
    expect(seen[0].cfg.model).toBe("sonnet");
    expect(seen[0].messages).toEqual([
      { role: "system", content: JUDGE_SYSTEM },
      { role: "user", content: judgeRequest(dir, item(), "Hi Priya.") },
    ]);
  });

  test("a reply that cannot be read gives a null score and keeps the tokens; nothing throws", async () => {
    const verdict = await judge(scripted("What a lovely email!").chat, cfg, dir, item(), "Hi Priya.");
    expect(verdict).toMatchObject({ score: null, invented: null, voice: null, relevance: null, wouldSend: null, failed: false });
    expect(verdict.note).toContain("could not be read");
    expect(verdict.usage.input).toBe(900);
  });

  test("a failed call gives a null score, marked as failed", async () => {
    const verdict = await judge(scripted(new Error("claude exited with code 1")).chat, cfg, dir, item(), "Hi Priya.");
    expect(verdict).toMatchObject({ score: null, failed: true, usage: { input: 0, output: 0, cached: 0 }, apiMs: 0 });
    expect(verdict.note).toBe("judge error: claude exited with code 1");
  });

  test("the verdict lands in the row's judge fields and nowhere else", async () => {
    const row = blankRow({ runId: "t", arm: "B", world: "train", repeat: 1, model: "haiku", engine: "claude" }, item(), { name: "first_touch", version: 0 });
    Object.assign(row, { input: 1000, output: 100, cached: 200, solved: true });
    applyVerdict(row, await judge(scripted(GOOD).chat, cfg, dir, item(), "Hi Priya."));
    expect(row).toMatchObject({
      judgeScore: 4, judgeInvented: false, judgeVoice: 4, judgeRelevance: 5, judgeWouldSend: true, judgeNote: "Close to the examples.",
      judgeInput: 900, judgeOutput: 60, input: 1000, output: 100, cached: 200,
    });

    // Judge tokens are never part of an arm's totals.
    const out = join(root, "run");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "runs.jsonl"), JSON.stringify(row) + "\n");
    const summary = buildReport(out);
    expect(summary.arms.B).toMatchObject({ tokens: 1100, tokensPerSolved: 1100, uncachedInputPerSolved: 800 });
  });
});
