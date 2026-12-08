import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Agent } from "../src/agent";
import { loadConfig, type Config } from "../src/config";
import { EventLog, readEvents } from "../src/events";
import type { ChatFn, Reply } from "../src/llm";
import { GENERAL_HARNESS, harnessPrompt, loadHarness, type Harness } from "../src/harness";
import { parseArgs } from "../src/main";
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

// ---- Command-line flags ----

describe("harness and engine flags", () => {
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../src/main.ts"), ...args], {
      cwd: workspace,
      env: { ...process.env, OX_BASE_URL: "http://127.0.0.1:9/v1", OX_MODEL: "mock", OX_API_KEY: "secret", OX_ENGINE: "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };

  test("parseArgs reads --harness and --engine", () => {
    expect(parseArgs(["ask", "--harness", "h.json", "--engine", "claude", "hi"])).toMatchObject({
      command: "ask",
      harness: "h.json",
      engine: "claude",
      prompt: "hi",
    });
    expect(() => parseArgs(["ask", "--engine"])).toThrow("needs a value");
  });

  test("the engine comes from OX_ENGINE or settings and defaults to http", () => {
    const home = join(root, "empty-home");
    expect(loadConfig({ OX_HOME: home, OX_ENGINE: "claude" }).engine).toBe("claude");
    expect(loadConfig({ OX_HOME: home }).engine).toBe("http");
    const withFile = join(root, "file-home");
    mkdirSync(withFile, { recursive: true });
    writeFileSync(join(withFile, "settings.json"), JSON.stringify({ engine: "claude" }));
    expect(loadConfig({ OX_HOME: withFile }).engine).toBe("claude");
    expect(loadConfig({ OX_HOME: withFile, OX_ENGINE: "http" }).engine).toBe("http");
  });

  test("an unknown engine or an unreadable harness exits 2", async () => {
    const engine = await run(["ask", "--engine", "telepathy", "hi"]);
    expect(engine.code).toBe(2);
    expect(engine.stderr).toContain("--engine must be http or claude");
    const harness = await run(["ask", "--harness", join(root, "nope.json"), "hi"]);
    expect(harness.code).toBe(2);
    expect(harness.stderr).toContain("nope.json");
  });

  test("ask --json reports hit_limit and api_ms, and uses the harness file", async () => {
    const bodies: any[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        const chunks = [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_0", function: { name: "list_files", arguments: "{}" } }] } }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
        ];
        return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    try {
      const file = harnessFile("two-steps", { ...sample, tools: ["list_files"], maxSteps: 2 });
      const { stdout, code } = await run(["ask", "--json", "--harness", file, "loop"], { OX_BASE_URL: `http://localhost:${server.port}/v1` });
      const out = JSON.parse(stdout);
      expect(out).toMatchObject({ hit_limit: true, steps: 2, api_ms: 0, usage: { input: 20, output: 4, cached: 0 } });
      expect(code).toBe(1);
      expect(out.exit_code).toBe(1);
      expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual(["list_files"]);
      expect(bodies[0].messages[0].content).toContain("You only read files.");
    } finally {
      server.stop(true);
    }
  });
});
