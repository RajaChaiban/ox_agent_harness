import { describe, expect, test } from "bun:test";
import { makeClaudeChat, mapUsage, parseReply, protocolPrompt, renderTranscript } from "../src/claude-engine";
import type { Config } from "../src/config";
import { TOOL_SPECS } from "../src/tools";

// No test here starts the real claude command: the process runner is always injected.

const cfg: Config = { baseUrl: "http://unused", model: "haiku", keySource: "none", mode: "auto", engine: "claude" };

const conversation = [
  { role: "system", content: "You are a test agent." },
  { role: "user", content: "Read a.txt" },
  {
    role: "assistant",
    content: "Reading.",
    tool_calls: [{ id: "call_0", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
  },
  { role: "tool", tool_call_id: "call_0", content: "    1  alpha" },
  { role: "assistant", content: "It says alpha." },
];

/** What `claude -p --output-format json` prints, cut down to the fields the engine reads. */
const output = (result: string, extra: object = {}) =>
  JSON.stringify({
    type: "result",
    is_error: false,
    duration_api_ms: 1200,
    result,
    usage: { input_tokens: 3, cache_creation_input_tokens: 789, cache_read_input_tokens: 0, output_tokens: 9 },
    ...extra,
  });

describe("claude engine helpers", () => {
  test("renderTranscript writes each message in a fixed text form", () => {
    const text = renderTranscript(conversation.slice(1));
    expect(text).toBe(
      [
        "USER:\nRead a.txt",
        'ASSISTANT:\n{"text":"Reading.","calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}',
        "TOOL RESULT read_file (call_0):\n    1  alpha",
        'ASSISTANT:\n{"text":"It says alpha.","calls":[]}',
      ].join("\n\n"),
    );
    expect(renderTranscript(conversation.slice(1))).toBe(text);
  });

  test("renderTranscript keeps arguments that were not valid JSON as text", () => {
    const text = renderTranscript([
      { role: "assistant", content: "", tool_calls: [{ id: "call_0", function: { name: "read_file", arguments: "{not json" } }] },
      { role: "tool", tool_call_id: "call_0", content: "arguments were not valid JSON" },
    ]);
    expect(text).toContain('"arguments":"{not json"');
    expect(text).toContain("TOOL RESULT read_file (call_0):");
  });

  test("protocolPrompt names every tool and never changes", () => {
    const prompt = protocolPrompt(TOOL_SPECS);
    for (const name of ["read_file", "write_file", "edit_file", "list_files", "search", "shell"]) expect(prompt).toContain(`"${name}"`);
    expect(prompt).toContain('{"text": string, "calls": [{"name": string, "arguments": object}]}');
    expect(protocolPrompt(TOOL_SPECS)).toBe(prompt);
    expect(protocolPrompt([])).toContain("no tools");
  });

  test("parseReply reads plain, fenced and wrapped JSON", () => {
    expect(parseReply('{"text":"done","calls":[]}')).toEqual({ text: "done", calls: [] });
    expect(parseReply('```json\n{"text":"done","calls":[]}\n```')).toEqual({ text: "done", calls: [] });
    expect(parseReply('Sure, here it is:\n{"text":"hi","calls":[]}\nHope that helps.')).toEqual({ text: "hi", calls: [] });
    expect(parseReply('{"text":"final only"}')).toEqual({ text: "final only", calls: [] });
  });

  test("parseReply turns calls into tool calls with string arguments and ids", () => {
    const reply = parseReply(
      '{"text":"","calls":[{"name":"read_file","arguments":{"path":"a.txt"}},{"name":"list_files","arguments":{}},{"name":"search"}]}',
    );
    expect(reply).toEqual({
      text: "",
      calls: [
        { id: "call_0", name: "read_file", arguments: '{"path":"a.txt"}' },
        { id: "call_1", name: "list_files", arguments: "{}" },
        { id: "call_2", name: "search", arguments: "{}" },
      ],
    });
  });

  test("parseReply keeps a final answer the model gave as an object instead of a string", () => {
    expect(parseReply('{"text":{"score":4,"note":"fine"},"calls":[]}')).toEqual({ text: '{"score":4,"note":"fine"}', calls: [] });
    expect(parseReply('{"text":null,"calls":[]}')).toEqual({ text: "", calls: [] });
  });

  test("parseReply gives null for anything else", () => {
    expect(parseReply("I think the answer is 4.")).toBeNull();
    expect(parseReply("{not json}")).toBeNull();
    expect(parseReply('{"answer":4}')).toBeNull();
    expect(parseReply('{"text":"x","calls":[{"arguments":{}}]}')).toBeNull();
    expect(parseReply('{"text":"x","calls":"none"}')).toBeNull();
    expect(parseReply("")).toBeNull();
  });

  test("mapUsage counts cached and newly cached tokens as input", () => {
    expect(mapUsage({ input_tokens: 3, cache_creation_input_tokens: 789, cache_read_input_tokens: 0, output_tokens: 9 })).toEqual({
      input: 792,
      output: 9,
      cached: 0,
    });
    expect(mapUsage({ input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 700, output_tokens: 4 })).toEqual({
      input: 705,
      output: 4,
      cached: 700,
    });
    expect(mapUsage(undefined)).toEqual({ input: 0, output: 0, cached: 0 });
  });
});

describe("claude engine", () => {
  function runner(outputs: string[]) {
    const runs: { args: string[]; stdin: string }[] = [];
    const run = async (args: string[], stdin: string) => {
      runs.push({ args, stdin });
      return outputs.shift() ?? "";
    };
    return { run, runs };
  }
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  test("a clean reply becomes tool calls, usage and API time", async () => {
    const { run, runs } = runner([output('{"text":"","calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}')]);
    const shown: string[] = [];
    const reply = await makeClaudeChat(run)(cfg, conversation.slice(0, 2), TOOL_SPECS, (t) => shown.push(t));
    expect(reply).toEqual({
      text: "",
      calls: [{ id: "call_0", name: "read_file", arguments: '{"path":"a.txt"}' }],
      usage: { input: 792, output: 9, cached: 0 },
      apiMs: 1200,
    });
    expect(shown).toEqual([]);

    expect(runs.length).toBe(1);
    const { args, stdin } = runs[0];
    expect(stdin).toBe("USER:\nRead a.txt");
    expect(args).toContain("-p");
    for (const flag of ["--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) expect(args).toContain(flag);
    expect(args).not.toContain("--bare");
    expect(after(args, "--tools")).toBe("");
    expect(after(args, "--model")).toBe("haiku");
    expect(after(args, "--output-format")).toBe("json");
    expect(after(args, "--system-prompt")).toBe("You are a test agent." + protocolPrompt(TOOL_SPECS));
  });

  test("the final text is shown and a gateway-style model id falls back to haiku", async () => {
    const { run, runs } = runner([output('{"text":"All done.","calls":[]}')]);
    const shown: string[] = [];
    const reply = await makeClaudeChat(run)({ ...cfg, model: "deepseek/deepseek-v4-flash" }, conversation, TOOL_SPECS, (t) => shown.push(t));
    expect(reply.text).toBe("All done.");
    expect(reply.calls).toEqual([]);
    expect(shown).toEqual(["All done."]);
    expect(after(runs[0].args, "--model")).toBe("haiku");
    expect(runs[0].stdin).toBe(renderTranscript(conversation.slice(1)));
  });

  test("an answer that is not JSON gets one retry, and both usages count", async () => {
    const { run, runs } = runner([output("Let me think about that."), output('{"text":"4","calls":[]}', { duration_api_ms: 300 })]);
    const reply = await makeClaudeChat(run)(cfg, conversation.slice(0, 2), TOOL_SPECS);
    expect(reply).toEqual({ text: "4", calls: [], usage: { input: 1584, output: 18, cached: 0 }, apiMs: 1500 });
    expect(runs.length).toBe(2);
    expect(runs[1].stdin).toBe(
      "USER:\nRead a.txt\n\nUSER:\nYour last answer was not valid JSON. Answer again with only the JSON object.",
    );
  });

  test("two answers that are not JSON end the turn with the raw text", async () => {
    const { run, runs } = runner([output("First try."), output("Second try.")]);
    const reply = await makeClaudeChat(run)(cfg, conversation.slice(0, 2), TOOL_SPECS);
    expect(reply.text).toBe("Second try.");
    expect(reply.calls).toEqual([]);
    expect(reply.usage.input).toBe(1584);
    expect(runs.length).toBe(2);
  });

  test("is_error and unreadable output throw with the start of the output", async () => {
    const failed = runner([output("Credit balance is too low", { is_error: true })]);
    await expect(makeClaudeChat(failed.run)(cfg, conversation.slice(0, 2), TOOL_SPECS)).rejects.toThrow("Credit balance is too low");
    const garbage = runner(["x".repeat(900)]);
    const error = await makeClaudeChat(garbage.run)(cfg, conversation.slice(0, 2), TOOL_SPECS).catch((e) => e as Error);
    expect(error.message).toContain("x".repeat(600));
    expect(error.message).not.toContain("x".repeat(601));
  });
});
