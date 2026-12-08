import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Agent } from "../src/agent";
import { loadConfig, type Config } from "../src/config";
import { EventLog, readEvents, summarize, toMessages } from "../src/events";
import { StreamParser } from "../src/llm";
import { lessonPrompt, parseArgs, slugify } from "../src/main";
import { isRoutine, needsApproval } from "../src/perm";
import { TOOL_SPECS, riskOf, runTool } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "ox-test-"));
const workspace = join(root, "workspace");
process.env.OX_HOME = join(root, "home");

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("stream parser", () => {
  test("collects text across chunks", () => {
    const p = new StreamParser();
    expect(p.feed('data: {"choices":[{"delta":{"content":"Hel"}}]}')).toBe("Hel");
    p.feed('data: {"choices":[{"delta":{"content":"lo"}}]}');
    p.feed("data: [DONE]");
    expect(p.text).toBe("Hello");
    expect(p.done).toBe(true);
  });

  test("joins tool call argument fragments", () => {
    const p = new StreamParser();
    p.feed('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}');
    p.feed('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}}]}}]}');
    expect(p.calls).toEqual([{ id: "c1", name: "read_file", arguments: '{"path":"a.txt"}' }]);
  });

  test("reads usage in OpenAI and DeepSeek shapes", () => {
    const a = new StreamParser();
    a.feed('data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":80}}}');
    expect(a.usage).toEqual({ input: 100, output: 7, cached: 80 });
    const b = new StreamParser();
    b.feed('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":3,"prompt_cache_hit_tokens":40}}');
    expect(b.usage).toEqual({ input: 50, output: 3, cached: 40 });
  });

  test("ignores comments and surfaces provider errors", () => {
    const p = new StreamParser();
    expect(p.feed(": keep-alive")).toBeNull();
    expect(p.feed("")).toBeNull();
    expect(() => p.feed('data: {"error":{"message":"bad model"}}')).toThrow("bad model");
  });
});

describe("permissions", () => {
  test("routine commands are recognised", () => {
    expect(isRoutine("git status")).toBe(true);
    expect(isRoutine("bun test --watch")).toBe(true);
    expect(isRoutine("  ls -la  ")).toBe(true);
  });

  test("chained or unknown commands are not routine", () => {
    for (const cmd of ["git status; rm -rf /", "echo hi > x.txt", "cat a | sh", "git push", "lsblk", ""]) {
      expect(isRoutine(cmd)).toBe(false);
    }
  });

  test("modes gate writes and shell", () => {
    const push = { kind: "shell", command: "git push" } as const;
    const diff = { kind: "shell", command: "git diff" } as const;
    expect(needsApproval("full-access", push)).toBeNull();
    expect(needsApproval("auto", push)).toContain("git push");
    expect(needsApproval("auto", diff)).toBeNull();
    expect(needsApproval("ask", diff)).toContain("git diff");
    expect(needsApproval("auto", { kind: "write-inside" })).toBeNull();
    expect(needsApproval("auto", { kind: "write-outside" })).toContain("OUTSIDE");
    expect(needsApproval("ask", { kind: "write-inside" })).not.toBeNull();
    expect(needsApproval("ask", { kind: "read" })).toBeNull();
  });
});

describe("tools", () => {
  test("risk separates inside and outside writes", () => {
    expect(riskOf("write_file", { path: "a.txt" }, workspace).kind).toBe("write-inside");
    expect(riskOf("edit_file", { path: "../a.txt" }, workspace).kind).toBe("write-outside");
    expect(riskOf("read_file", { path: "../a.txt" }, workspace).kind).toBe("read");
    expect(riskOf("nope", {}, workspace).kind).toBe("unknown");
  });

  test("write, read and edit round trip", async () => {
    await runTool("write_file", { path: "sub/a.txt", content: "one\ntwo\ntwo\n" }, workspace);
    const read = await runTool("read_file", { path: "sub/a.txt", offset: 2, limit: 1 }, workspace);
    expect(read.output).toBe("    2  two");

    const ambiguous = await runTool("edit_file", { path: "sub/a.txt", old_string: "two", new_string: "2" }, workspace);
    expect(ambiguous.ok).toBe(false);

    const edited = await runTool("edit_file", { path: "sub/a.txt", old_string: "one", new_string: "$1 & $&" }, workspace);
    expect(edited.ok).toBe(true);
    expect(readFileSync(join(workspace, "sub/a.txt"), "utf8")).toBe("$1 & $&\ntwo\ntwo\n");

    const all = await runTool("edit_file", { path: "sub/a.txt", old_string: "two", new_string: "2", replace_all: true }, workspace);
    expect(all.output).toContain("replaced 2");

    const missing = await runTool("edit_file", { path: "sub/a.txt", old_string: "zzz", new_string: "y" }, workspace);
    expect(missing.ok).toBe(false);
    expect((await runTool("read_file", { path: "nope.txt" }, workspace)).ok).toBe(false);
    expect((await runTool("write_file", { path: "x.txt" }, workspace)).output).toContain("missing string argument");
  });

  test("list and search skip dependency folders", async () => {
    await runTool("write_file", { path: "src/main.rs", content: "fn main() {}\n" }, workspace);
    await runTool("write_file", { path: "node_modules/x/index.js", content: "fn main\n" }, workspace);
    const listed = await runTool("list_files", {}, workspace);
    expect(listed.output).toContain("src/main.rs");
    expect(listed.output).not.toContain("node_modules");
    const found = await runTool("search", { pattern: "fn main" }, workspace);
    expect(found.output).toContain("src/main.rs:1:");
    expect(found.output).not.toContain("node_modules");
  });

  test("shell reports output and failure", async () => {
    const ok = await runTool("shell", { command: "echo hello" }, workspace);
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain("hello");
    expect(ok.output).toContain("[exit code 0]");
    expect((await runTool("shell", { command: "exit 3" }, workspace)).ok).toBe(false);
  });
});

describe("command line", () => {
  test("parses commands, flags and prompt", () => {
    expect(parseArgs(["ask", "--json", "fix", "the", "bug", "--model", "m"])).toMatchObject({
      command: "ask",
      json: true,
      prompt: "fix the bug",
      model: "m",
    });
    expect(parseArgs(["-c"])).toMatchObject({ command: "", resume: true });
    expect(() => parseArgs(["bogus"])).toThrow("unknown command");
    expect(() => parseArgs(["--model"])).toThrow("needs a value");
    expect(() => parseArgs(["--nope"])).toThrow("unknown option");
  });

  test("lesson prompt names a safe file path", () => {
    expect(slugify("How HTTP works?!")).toBe("how-http-works");
    expect(slugify("???")).toBe("lesson");
    const prompt = lessonPrompt("How HTTP works", "I like analogies");
    expect(prompt).toContain("lessons/how-http-works.html");
    expect(prompt).toContain("I like analogies");
  });

  test("config prefers environment and never needs a key for local endpoints", () => {
    const cfg = loadConfig({ OX_HOME: join(root, "empty"), OX_BASE_URL: "http://x/v1/", OX_MODEL: "m", OX_MODE: "ask" });
    expect(cfg).toMatchObject({ baseUrl: "http://x/v1", model: "m", mode: "ask", keySource: "none" });
    expect(loadConfig({ OX_HOME: join(root, "empty"), AI_GATEWAY_API_KEY: "k" }).keySource).toBe("env AI_GATEWAY_API_KEY");
  });
});

// ---- End to end against a fake OpenAI-compatible server ----

const sse = (chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
const textReply = (text: string, usage: object) =>
  sse([{ choices: [{ delta: { content: text } }] }, { choices: [], usage }]);
const toolReply = (calls: { name: string; args: object }[], usage: object) =>
  sse([
    {
      choices: [
        {
          delta: {
            tool_calls: calls.map((c, index) => ({
              index,
              id: `call_${index}`,
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    },
    { choices: [], usage },
  ]);

let server: ReturnType<typeof Bun.serve>;
let requests: any[] = [];
let script: ((body: any) => Response)[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      requests.push({ body, auth: req.headers.get("authorization") });
      const next = script.shift();
      return next ? next(body) : new Response("script exhausted", { status: 500 });
    },
  });
});
afterAll(() => server.stop(true));

function agentFor(name: string, mode: Config["mode"], ask?: (q: string) => Promise<string | null>) {
  requests = [];
  const cfg: Config = { baseUrl: `http://localhost:${server.port}/v1`, model: "mock", apiKey: "secret", keySource: "test", mode };
  const logPath = join(root, "logs", `${name}.jsonl`);
  return { agent: new Agent({ cfg, cwd: workspace, log: new EventLog(logPath), show: false, ask }), logPath, cfg };
}

describe("agent loop", () => {
  test("runs tools over several steps and reports usage", async () => {
    const { agent, logPath, cfg } = agentFor("steps", "auto");
    script = [
      () => toolReply([{ name: "write_file", args: { path: "hello.txt", content: "hi" } }], { prompt_tokens: 100, completion_tokens: 10 }),
      () => textReply("Done.", { prompt_tokens: 130, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 100 } }),
    ];
    const result = await agent.runTurn("make hello.txt");

    expect(result.text).toBe("Done.");
    expect(result.steps).toBe(2);
    expect(result.usage).toEqual({ input: 230, output: 15, cached: 100 });
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("hi");
    expect(requests[0].auth).toBe("Bearer secret");
    expect(requests[0].body.tools).toEqual(JSON.parse(JSON.stringify(TOOL_SPECS)));

    // Cache discipline: the second request starts with exactly what the first one sent.
    const first = requests[0].body.messages;
    expect(requests[1].body.messages.slice(0, first.length)).toEqual(first);
    expect(requests[1].body.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_0" });

    // The session can be rebuilt from the log alone.
    const events = readEvents(logPath);
    expect(summarize(events)).toMatchObject({ turns: 1, steps: 2, usage: { input: 230, output: 15, cached: 100 } });
    const resumed = new Agent({ cfg, cwd: workspace, log: new EventLog(logPath), show: false, history: toMessages(events) });
    expect(resumed.messages).toEqual(agent.messages);
  });

  test("several read-only calls in one step all get answers", async () => {
    const { agent } = agentFor("batch", "auto");
    writeFileSync(join(workspace, "a.md"), "alpha\n");
    writeFileSync(join(workspace, "b.md"), "beta\n");
    script = [
      () => toolReply([{ name: "read_file", args: { path: "a.md" } }, { name: "read_file", args: { path: "b.md" } }], {}),
      () => textReply("Read both.", {}),
    ];
    const result = await agent.runTurn("read both");
    expect(result.steps).toBe(2);
    const tools = requests[1].body.messages.filter((m: any) => m.role === "tool");
    expect(tools.map((m: any) => m.tool_call_id)).toEqual(["call_0", "call_1"]);
    expect(tools[0].content).toContain("alpha");
    expect(tools[1].content).toContain("beta");
  });

  test("denies risky actions when nobody can approve, and tells the model", async () => {
    const { agent } = agentFor("deny", "auto");
    script = [
      () => toolReply([{ name: "shell", args: { command: "git push" } }, { name: "write_file", args: { path: "../escape.txt", content: "x" } }], {}),
      () => textReply("I could not do that.", {}),
    ];
    await agent.runTurn("push it");
    const tools = requests[1].body.messages.filter((m: any) => m.role === "tool");
    expect(tools[0].content).toContain("Denied");
    expect(tools[1].content).toContain("Denied");
    expect(existsSync(resolve(workspace, "../escape.txt"))).toBe(false);
    expect(agent.toolLog.map((t) => t.ok)).toEqual([false, false]);
  });

  test("asks the person in ask mode and honours the answer", async () => {
    const questions: string[] = [];
    const { agent } = agentFor("approve", "ask", async (q) => {
      questions.push(q);
      return questions.length === 1 ? "y" : "n";
    });
    script = [
      () => toolReply([{ name: "write_file", args: { path: "yes.txt", content: "1" } }, { name: "write_file", args: { path: "no.txt", content: "2" } }], {}),
      () => textReply("ok", {}),
    ];
    await agent.runTurn("write two files");
    expect(questions.length).toBe(2);
    expect(existsSync(join(workspace, "yes.txt"))).toBe(true);
    expect(existsSync(join(workspace, "no.txt"))).toBe(false);
  });

  test("long tool output is saved to disk and trimmed in the conversation", async () => {
    const { agent } = agentFor("offload", "auto");
    writeFileSync(join(workspace, "big.txt"), Array.from({ length: 1500 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n"));
    script = [() => toolReply([{ name: "read_file", args: { path: "big.txt" } }], {}), () => textReply("big", {})];
    await agent.runTurn("read big");
    const content: string = requests[1].body.messages.at(-1).content;
    expect(content.length).toBeLessThan(7000);
    expect(content).toContain("line 0 ");
    expect(content).toContain("line 1499 ");
    const saved = content.match(/saved to (.+?\.txt)/)![1];
    expect(readFileSync(saved, "utf8")).toContain("line 750 ");
  });

  test("bad tool arguments and server errors are handled", async () => {
    const { agent } = agentFor("errors", "auto");
    script = [
      () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "read_file", arguments: "{not json" } }] } }] }]),
      () => textReply("recovered", {}),
    ];
    expect((await agent.runTurn("x")).text).toBe("recovered");
    expect(requests[1].body.messages.at(-1).content).toContain("not valid JSON");

    script = [() => new Response('{"error":"no credit"}', { status: 402 })];
    await expect(agent.runTurn("y")).rejects.toThrow("HTTP 402");
  });
});

describe("the ox command", () => {
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../src/main.ts"), ...args], {
      cwd: workspace,
      env: { ...process.env, OX_BASE_URL: `http://localhost:${server.port}/v1`, OX_MODEL: "mock", OX_API_KEY: "secret", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  };

  test("ask --json prints one JSON object", async () => {
    script = [
      () => toolReply([{ name: "list_files", args: { contains: ".md" } }], { prompt_tokens: 10, completion_tokens: 2 }),
      () => textReply("Two markdown files.", { prompt_tokens: 20, completion_tokens: 4 }),
    ];
    const { stdout, code } = await run(["ask", "--json", "count markdown files"]);
    expect(code).toBe(0);
    const out = JSON.parse(stdout);
    expect(out).toMatchObject({ final_output: "Two markdown files.", exit_code: 0, steps: 2, usage: { input: 30, output: 6, cached: 0 } });
    expect(out.tool_calls).toEqual([{ name: "list_files", arguments: '{"contains":".md"}', ok: true }]);
  });

  test("learn writes the lesson file and stats reads the session", async () => {
    script = [
      (body) => {
        const path = body.messages.at(-1).content.match(/lessons\/[a-z0-9-]+\.html/)[0];
        return toolReply([{ name: "write_file", args: { path, content: "<h1>HTTP</h1>" } }], { prompt_tokens: 50, completion_tokens: 9 });
      },
      () => textReply("lessons/how-http-works.html", { prompt_tokens: 70, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 35 } }),
    ];
    const learn = await run(["learn", "How HTTP works"]);
    expect(learn.code).toBe(0);
    expect(readFileSync(join(workspace, "lessons/how-http-works.html"), "utf8")).toBe("<h1>HTTP</h1>");
    expect(learn.stderr).toContain("2 step(s)");

    const stats = await run(["stats"]);
    expect(stats.stdout).toContain("1 turn(s) · 2 step(s) · 120 in / 12 out tokens · 29% cached");
  });

  test("status never prints the key; errors exit non-zero", async () => {
    const status = await run(["status"]);
    expect(status.stdout).toContain("env OX_API_KEY");
    expect(status.stdout).not.toContain("secret");

    script = [() => new Response("nope", { status: 401 })];
    const failed = await run(["ask", "hi"]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("HTTP 401");
    expect((await run(["ask"])).code).toBe(2);
  });
});
