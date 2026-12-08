import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent";
import type { Config } from "../src/config";
import { EventLog, readEvents } from "../src/events";
import type { ChatFn, Reply } from "../src/llm";
import { GENERAL_HARNESS, harnessPrompt, loadHarness, type Harness } from "../src/harness";
import { TOOL_SPECS, type ExtraTool } from "../src/tools";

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

// ---- The agent with a harness, a scripted engine and extra tools ----

const cfg: Config = { baseUrl: "http://unused", model: "scripted", keySource: "test", mode: "full-access" };
const call = (name: string, args: object, id = "call_0") => ({ id, name, arguments: JSON.stringify(args) });
const reply = (text: string, calls: Reply["calls"] = [], usage = { input: 10, output: 2, cached: 4 }, apiMs?: number): Reply =>
  apiMs === undefined ? { text, calls, usage } : { text, calls, usage, apiMs };

/** An engine that returns the given replies in order and records what it was sent. */
function scripted(replies: Reply[]) {
  const seen: { messages: any[]; tools: any }[] = [];
  let i = 0;
  const chat: ChatFn = async (_cfg, messages, tools) => {
    seen.push({ messages: JSON.parse(JSON.stringify(messages)), tools });
    const next = replies[Math.min(i++, replies.length - 1)];
    return { ...next, usage: { ...next.usage } };
  };
  return { chat, seen };
}

let logs = 0;
function agentWith(harness: Harness, replies: Reply[], extraTools?: Record<string, ExtraTool>) {
  const engine = scripted(replies);
  const logPath = join(root, "logs", `${++logs}.jsonl`);
  const agent = new Agent({ cfg, cwd: workspace, log: new EventLog(logPath), show: false, harness, chat: engine.chat, extraTools });
  return { agent, logPath, ...engine };
}

const names = (tools: any) => tools.map((t: any) => t.function.name);

describe("agent with a harness", () => {
  test("the engine only sees the harness's tools and prompt", async () => {
    const { agent, seen } = agentWith(sample, [reply("ok")]);
    await agent.runTurn("hello");
    expect(names(seen[0].tools)).toEqual(["read_file"]);
    expect(seen[0].messages[0].content).toBe(harnessPrompt(sample, workspace));
  });

  test("a tool outside the harness is refused and does not run", async () => {
    const { agent, seen } = agentWith(sample, [reply("", [call("shell", { command: "echo hi > made.txt" })]), reply("could not")]);
    const result = await agent.runTurn("make a file");
    expect(result.text).toBe("could not");
    const toolMessage = seen[1].messages.at(-1);
    expect(toolMessage.role).toBe("tool");
    expect(toolMessage.content).toContain("not available in this harness");
    expect(existsSync(join(workspace, "made.txt"))).toBe(false);
    expect(agent.toolLog).toEqual([{ name: "shell", arguments: '{"command":"echo hi > made.txt"}', ok: false }]);
  });

  test("the step limit is a result, with usage", async () => {
    const harness = { ...sample, tools: ["list_files"], maxSteps: 3 };
    const { agent, seen, logPath } = agentWith(harness, [reply("looking", [call("list_files", {})], { input: 10, output: 2, cached: 4 })]);
    const result = await agent.runTurn("loop forever");
    expect(result.hitLimit).toBe(true);
    expect(result.steps).toBe(3);
    expect(result.usage).toEqual({ input: 30, output: 6, cached: 12 });
    expect(seen.length).toBe(3);
    expect(readEvents(logPath).at(-1)).toMatchObject({ type: "turn_end", steps: 3, hitLimit: true });
  });

  test("a turn that ends on its own does not hit the limit", async () => {
    const { agent, logPath } = agentWith(sample, [reply("done")]);
    const result = await agent.runTurn("hi");
    expect(result).toMatchObject({ text: "done", steps: 1, hitLimit: false, apiMs: 0 });
    expect(readEvents(logPath).at(-1)).toMatchObject({ type: "turn_end", hitLimit: false });
  });

  test("an extra tool is offered, run with parsed arguments, and its result reaches the model", async () => {
    const got: Record<string, unknown>[] = [];
    const ping: ExtraTool = {
      spec: { type: "function", function: { name: "ping", description: "Answer pong.", parameters: { type: "object", properties: { n: { type: "integer" } }, required: [] } } },
      risk: "read",
      run: async (args) => {
        got.push(args);
        return { ok: true, output: `pong ${args.n}` };
      },
    };
    const harness = { ...sample, tools: ["ping", "read_file"] };
    const { agent, seen } = agentWith(harness, [reply("", [call("ping", { n: 7 })]), reply("got it")], { ping });
    await agent.runTurn("ping please");
    expect(names(seen[0].tools)).toEqual(["read_file", "ping"]);
    expect(seen[0].tools[1]).toEqual(ping.spec);
    expect(got).toEqual([{ n: 7 }]);
    expect(seen[1].messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_0", content: "pong 7" });
    expect(agent.toolLog[0].ok).toBe(true);
  });

  test("write extra tools run in order; an extra tool left out of the harness is refused", async () => {
    const order: string[] = [];
    const slow = (name: string, ms: number): ExtraTool => ({
      spec: { type: "function", function: { name, description: name, parameters: { type: "object", properties: {}, required: [] } } },
      risk: "write",
      run: async () => {
        order.push(`${name} start`);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`${name} end`);
        return { ok: true, output: name };
      },
    });
    const extraTools = { first: slow("first", 20), second: slow("second", 1), hidden: slow("hidden", 1) };
    const harness = { ...sample, tools: ["first", "second"] };
    const calls = [call("first", {}, "call_0"), call("second", {}, "call_1"), call("hidden", {}, "call_2")];
    const { agent, seen } = agentWith(harness, [reply("", calls), reply("done")], extraTools);
    await agent.runTurn("go");
    expect(order).toEqual(["first start", "first end", "second start", "second end"]);
    expect(seen[1].messages.at(-1).content).toContain("not available in this harness");
  });

  test("a harness naming an unknown tool is rejected when the agent is built", () => {
    expect(() => agentWith({ ...sample, tools: ["read_file", "teleport"] }, [reply("x")])).toThrow("teleport");
  });

  test("apiMs is the sum of the replies' apiMs", async () => {
    const harness = { ...sample, tools: ["list_files"] };
    const { agent } = agentWith(harness, [
      reply("", [call("list_files", {})], undefined, 120),
      reply("", [call("list_files", {})]),
      reply("done", [], undefined, 80),
    ]);
    const result = await agent.runTurn("time it");
    expect(result.apiMs).toBe(200);
    expect(result.steps).toBe(3);
  });
});
