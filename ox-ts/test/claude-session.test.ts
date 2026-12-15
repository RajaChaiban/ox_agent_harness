import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent";
import { RETRY_NOTE, parseReply, protocolPrompt } from "../src/claude-engine";
import { makeClaudeSession, shortProtocolPrompt } from "../src/claude-session";
import type { Config } from "../src/config";
import { EventLog } from "../src/events";
import type { Harness } from "../src/harness";
import type { ExtraTool } from "../src/tools";
import { fakeSpawner, type FakeTurn } from "./fake-claude-process";

// No test here starts the real claude command: the process starter is always a fake.

const root = mkdtempSync(join(tmpdir(), "ox-session-"));
mkdirSync(join(root, "work"), { recursive: true });
process.env.OX_HOME = join(root, "home");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cfg: Config = { baseUrl: "http://unused", model: "haiku", keySource: "none", mode: "full-access", engine: "claude-session" };
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

const echo: ExtraTool = {
  spec: { type: "function", function: { name: "echo", description: "Echo", parameters: { type: "object", properties: {} } } },
  risk: "read",
  run: async (args) => ({ ok: true, output: `echoed ${JSON.stringify(args)}` }),
};
const harness: Harness = { name: "h", version: 0, description: "d", prompt: "You echo.", tools: ["echo"], maxSteps: 5, lessons: [] };

let logs = 0;
const agentOn = (chat: ReturnType<typeof makeClaudeSession>) =>
  new Agent({ cfg, cwd: join(root, "work"), log: new EventLog(join(root, "logs", `${++logs}.jsonl`)), show: false, harness, chat, extraTools: { echo } });

/** Two tool steps, then a final answer, in the short format. */
const threeSteps = (content: string): FakeTurn => {
  if (content.startsWith("USER:")) return { text: '{"calls":[{"name":"echo","arguments":{"n":1}}]}' };
  if (content.includes('{"n":1}')) return { text: '{"calls":[{"name":"echo","arguments":{"n":2}}]}' };
  return { text: '{"text":"Done twice."}' };
};

describe("session engine: one process per job", () => {
  test("a 3-step job starts one process and sends 3 user messages, each only the new part", async () => {
    const { spawn, procs } = fakeSpawner(threeSteps);
    const session = makeClaudeSession(spawn);
    const result = await agentOn(session).runTurn("Echo twice.");
    expect(result.text).toBe("Done twice.");
    expect(result.steps).toBe(3);
    expect(procs.length).toBe(1);
    expect(procs[0].sent).toEqual([
      "USER:\nEcho twice.",
      'TOOL RESULT echo (call_0):\nechoed {"n":1}',
      'TOOL RESULT echo (call_0):\nechoed {"n":2}',
    ]);
    // Per step usage comes from that step's own result: 3 x (3 + 100 + 500) input.
    expect(result.usage).toEqual({ input: 1809, output: 21, cached: 1500 });
    // claude reports API time summed over the process; each step gets its own share.
    expect(result.apiMs).toBe(300);
    expect(procs[0].killed).toBe(false);
    session.close();
    expect(procs[0].killed).toBe(true);
  });

  test("the process gets stream-json, the isolation flags and the short protocol prompt", async () => {
    const { spawn, procs } = fakeSpawner(threeSteps);
    const session = makeClaudeSession(spawn);
    await agentOn(session).runTurn("Echo twice.");
    session.close();
    const args = procs[0].args;
    expect(args).toContain("-p");
    expect(after(args, "--input-format")).toBe("stream-json");
    expect(after(args, "--output-format")).toBe("stream-json");
    for (const flag of ["--include-partial-messages", "--verbose", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) {
      expect(args).toContain(flag);
    }
    expect(args).not.toContain("--bare");
    expect(after(args, "--tools")).toBe("");
    expect(after(args, "--model")).toBe("haiku");
    const system = after(args, "--system-prompt");
    expect(system.startsWith("You echo.")).toBe(true);
    expect(system.endsWith(shortProtocolPrompt([echo.spec]))).toBe(true);
    expect(system).toContain('{"calls": [{"name": string, "arguments": object}]}');
    expect(system).toContain('{"text": string}');
  });

  test("a conversation that does not continue the open one starts a second process and ends the first", async () => {
    const { spawn, procs } = fakeSpawner(threeSteps);
    const session = makeClaudeSession(spawn);
    await agentOn(session).runTurn("Echo twice.");
    // A fresh agent: same system prompt, but its history does not extend the last one.
    await agentOn(session).runTurn("Echo again.");
    expect(procs.length).toBe(2);
    expect(procs[0].killed).toBe(true);
    expect(procs[1].sent[0]).toBe("USER:\nEcho again.");
    expect(procs[1].sent.length).toBe(3);
    session.close();
    expect(procs[1].killed).toBe(true);
  });

  test("a new system prompt also starts a new process, sent the whole history", async () => {
    const { spawn, procs } = fakeSpawner(() => ({ text: '{"text":"ok"}' }));
    const session = makeClaudeSession(spawn);
    const convo = [{ role: "system", content: "A" }, { role: "user", content: "hi" }];
    await session(cfg, convo, []);
    const longer = [{ role: "system", content: "B" }, { role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" }];
    await session(cfg, longer, []);
    expect(procs.length).toBe(2);
    expect(procs[0].killed).toBe(true);
    expect(procs[1].sent).toEqual(['USER:\nhi\n\nASSISTANT:\n{"text":"ok","calls":[]}\n\nUSER:\nagain']);
    session.close();
  });

  test("ttftMs is reported on every step and startMs only on the step that started the process", async () => {
    const { spawn } = fakeSpawner(() => ({ text: '{"text":"ok"}' }));
    const session = makeClaudeSession(spawn);
    const convo: any[] = [{ role: "system", content: "S" }, { role: "user", content: "one" }];
    const first = await session(cfg, convo, []);
    expect(typeof first.ttftMs).toBe("number");
    expect(typeof first.startMs).toBe("number");
    convo.push({ role: "assistant", content: "ok" }, { role: "user", content: "two" });
    const second = await session(cfg, convo, []);
    expect(typeof second.ttftMs).toBe("number");
    expect(second.startMs).toBeUndefined();
    session.close();
  });
});

describe("session engine: no process outlives a failure", () => {
  test("a step that never answers is stopped at the time limit and its process killed", async () => {
    const { spawn, procs } = fakeSpawner(() => ({ silent: true }));
    const session = makeClaudeSession(spawn, { timeoutMs: 40 });
    await expect(session(cfg, [{ role: "system", content: "S" }, { role: "user", content: "hi" }], [])).rejects.toThrow("stopped after");
    expect(procs[0].killed).toBe(true);
  });

  test("an error result throws and kills the process", async () => {
    const { spawn, procs } = fakeSpawner(() => ({ text: "Usage limit reached", error: true }));
    const session = makeClaudeSession(spawn);
    await expect(session(cfg, [{ role: "system", content: "S" }, { role: "user", content: "hi" }], [])).rejects.toThrow("Usage limit reached");
    expect(procs[0].killed).toBe(true);
  });

  test("output that ends without a result throws; the next call starts a new process", async () => {
    let calls = 0;
    const { spawn, procs } = fakeSpawner(() => (++calls === 1 ? { die: true } : { text: '{"text":"back"}' }));
    const session = makeClaudeSession(spawn);
    const convo = [{ role: "system", content: "S" }, { role: "user", content: "hi" }];
    await expect(session(cfg, convo, [])).rejects.toThrow("stopped before it answered");
    expect(procs[0].killed).toBe(true);
    expect((await session(cfg, convo, [])).text).toBe("back");
    expect(procs.length).toBe(2);
    session.close();
  });

  test("a turn that throws mid-way leaves the process killed once the caller closes", async () => {
    const { spawn, procs } = fakeSpawner(threeSteps);
    const session = makeClaudeSession(spawn);
    let n = 0;
    const failing = Object.assign(
      async (...a: Parameters<typeof session>) => {
        if (++n === 2) throw new Error("fell over");
        return session(...a);
      },
      { close: session.close },
    );
    try {
      await expect(agentOn(failing).runTurn("Echo twice.")).rejects.toThrow("fell over");
      expect(procs[0].killed).toBe(false);
    } finally {
      failing.close();
    }
    expect(procs[0].killed).toBe(true);
  });
});

describe("answer formats", () => {
  test("the short forms and the old long form all parse", () => {
    expect(parseReply('{"calls":[{"name":"echo","arguments":{"n":1}}]}')).toEqual({
      text: "",
      calls: [{ id: "call_0", name: "echo", arguments: '{"n":1}' }],
    });
    expect(parseReply('{"text":"All done."}')).toEqual({ text: "All done.", calls: [] });
    expect(parseReply('{"text":"x","calls":[{"name":"echo","arguments":{}}]}')).toEqual({
      text: "x",
      calls: [{ id: "call_0", name: "echo", arguments: "{}" }],
    });
    expect(parseReply("garbage")).toBeNull();
  });

  test("the short protocol prompt is shorter than the old one and names the same tools", () => {
    expect(shortProtocolPrompt([echo.spec]).length).toBeLessThan(protocolPrompt([echo.spec]).length);
    expect(shortProtocolPrompt([echo.spec])).toContain('"echo"');
    expect(shortProtocolPrompt([])).toContain("no tools");
  });

  test("garbage gets one retry in the same process, and both usages count", async () => {
    let n = 0;
    const { spawn, procs } = fakeSpawner(() => (++n === 1 ? { text: "Let me think." } : { text: '{"text":"4"}' }));
    const session = makeClaudeSession(spawn);
    const reply = await session(cfg, [{ role: "system", content: "S" }, { role: "user", content: "2+2?" }], []);
    expect(reply.text).toBe("4");
    expect(reply.usage).toEqual({ input: 1206, output: 14, cached: 1000 });
    expect(procs.length).toBe(1);
    expect(procs[0].sent).toEqual(["USER:\n2+2?", RETRY_NOTE]);
    session.close();
  });

  test("garbage twice ends the turn with the raw text and kills the process", async () => {
    const { spawn, procs } = fakeSpawner(() => ({ text: "Still thinking." }));
    const session = makeClaudeSession(spawn);
    const reply = await session(cfg, [{ role: "system", content: "S" }, { role: "user", content: "2+2?" }], []);
    expect(reply).toMatchObject({ text: "Still thinking.", calls: [] });
    expect(procs[0].sent.length).toBe(2);
    expect(procs[0].killed).toBe(true);
  });
});
