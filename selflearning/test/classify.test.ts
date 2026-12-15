import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Config } from "../../ox-ts/src/config";
import { loadHarness } from "../../ox-ts/src/harness";
import type { ChatFn } from "../../ox-ts/src/llm";
import { classify, classifierPrompt } from "../bench/classify";

const cfg: Config = { baseUrl: "http://unused", model: "scripted", keySource: "test", mode: "full-access" };
const harnesses = ["triage", "first_touch", "follow_up", "report"].map((n) =>
  loadHarness(resolve(import.meta.dir, "../harnesses", `${n}.json`)),
);

function scripted(text: string, apiMs?: number) {
  const seen: { messages: any[]; tools: unknown }[] = [];
  const chat: ChatFn = async (_cfg, messages, tools) => {
    seen.push({ messages: messages as any[], tools });
    return { text, calls: [], usage: { input: 200, output: 3, cached: 150 }, ...(apiMs === undefined ? {} : { apiMs }) };
  };
  return { chat, seen };
}

describe("classifier", () => {
  test("a clean name is the label, with usage and time", async () => {
    const { chat, seen } = scripted("follow_up", 450);
    const result = await classify(chat, cfg, harnesses, "Tom has not answered. Prepare another email.");
    expect(result.label).toBe("follow_up");
    expect(result.usage).toEqual({ input: 200, output: 3, cached: 150 });
    expect(result.apiMs).toBe(450);
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(seen.length).toBe(1);
    expect(seen[0].messages).toEqual([
      { role: "system", content: classifierPrompt(harnesses) },
      { role: "user", content: "Tom has not answered. Prepare another email." },
    ]);
  });

  test("case, quotes and a full stop are trimmed; a name inside a sentence counts", async () => {
    expect((await classify(scripted(' "Triage".\n').chat, cfg, harnesses, "x")).label).toBe("triage");
    expect((await classify(scripted("REPORT").chat, cfg, harnesses, "x")).label).toBe("report");
    expect((await classify(scripted("I would send this to first_touch, since the lead is new.").chat, cfg, harnesses, "x")).label).toBe("first_touch");
  });

  test("an unknown word, two names or nothing gives other", async () => {
    expect((await classify(scripted("billing").chat, cfg, harnesses, "x")).label).toBe("other");
    expect((await classify(scripted("other").chat, cfg, harnesses, "x")).label).toBe("other");
    expect((await classify(scripted("triage or report").chat, cfg, harnesses, "x")).label).toBe("other");
    expect((await classify(scripted("").chat, cfg, harnesses, "x")).label).toBe("other");
    expect((await classify(scripted("reporting").chat, cfg, harnesses, "x")).label).toBe("other");
    expect((await classify(scripted("x").chat, cfg, harnesses, "x")).apiMs).toBe(0);
  });

  test("the system text lists each harness and is identical on two calls", async () => {
    const a = scripted("triage");
    await classify(a.chat, cfg, harnesses, "first");
    await classify(a.chat, cfg, harnesses, "second");
    const system = a.seen[0].messages[0].content;
    expect(a.seen[1].messages[0].content).toBe(system);
    for (const h of harnesses) expect(system).toContain(`${h.name}: ${h.description}`);
    expect(system).toContain("Answer with one word: one of these names, or other.");
    expect(system).not.toContain(harnesses[0].prompt);
  });

  test("the engine receives an empty tool list", async () => {
    const { chat, seen } = scripted("report");
    await classify(chat, cfg, harnesses, "x");
    expect(seen[0].tools).toEqual([]);
  });
});
