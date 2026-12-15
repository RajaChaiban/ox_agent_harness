import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harnessPrompt, loadHarness } from "../../ox-ts/src/harness";
import { claudeCodeArgs, makeClaudeCodeRun, mcpConfig, mcpToolNames, readClaudeCodeResult, type ClaudeCodeRun } from "../bench/claude-code";
import { parseCycleArgs, runCycle, type RunRow } from "../bench/cycle";
import { fakeChat } from "../bench/fake-engine";
import { gtmTools } from "../gtm/tools";
import { readWorld } from "../gtm/world";

// Arms N and X hand the whole item to the claude command. Here that command is always a stand-in:
// no test starts the real one.

const root = mkdtempSync(join(tmpdir(), "gtm-claude-code-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const quiet = () => {};
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const output = (result: string, extra: object = {}) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 4,
    duration_api_ms: 2500,
    result,
    usage: { input_tokens: 20, cache_creation_input_tokens: 1000, cache_read_input_tokens: 3000, output_tokens: 150 },
    ...extra,
  });

describe("claude code arguments", () => {
  const paths = { model: "haiku", mcpConfigPath: "C:/run/mcp.json", promptPath: "C:/run/system.txt" };

  test("the nine outreach tools get their MCP names", () => {
    const names = mcpToolNames();
    expect(names.length).toBe(9);
    expect(names[0]).toBe("mcp__outreach__inbox_sync");
    expect(names).toContain("mcp__outreach__email_send");
  });

  test("the MCP config starts the tool server on the arm's world", () => {
    const config = mcpConfig("C:/run/world-N") as any;
    expect(Object.keys(config.mcpServers)).toEqual(["outreach"]);
    const server = config.mcpServers.outreach;
    expect(server.command).toBe(process.execPath);
    expect(server.args[0].replaceAll("\\", "/")).toEndWith("gtm/mcp-server.ts");
    expect(existsSync(server.args[0])).toBe(true);
    expect(server.args[1]).toBe("C:/run/world-N");
  });

  test("arm N: the harness prompt replaces the default and the built-in tools are off", () => {
    const args = claudeCodeArgs("N", paths);
    expect(args[0]).toBe("-p");
    for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) expect(args).toContain(flag);
    // Safe mode would switch the tool server off too; the user's settings are left out another way.
    expect(args).not.toContain("--safe-mode");
    expect(after(args, "--setting-sources")).toBe("project,local");
    expect(after(args, "--mcp-config")).toBe("C:/run/mcp.json");
    expect(after(args, "--allowedTools")).toBe(mcpToolNames().join(","));
    expect(after(args, "--tools")).toBe("");
    expect(after(args, "--system-prompt-file")).toBe("C:/run/system.txt");
    expect(after(args, "--model")).toBe("haiku");
    expect(after(args, "--output-format")).toBe("json");
    expect(args).not.toContain("--append-system-prompt-file");
  });

  test("arm X: the default prompt and tools stay, with the harness prompt appended", () => {
    const args = claudeCodeArgs("X", paths);
    expect(after(args, "--append-system-prompt-file")).toBe("C:/run/system.txt");
    expect(args).not.toContain("--system-prompt-file");
    expect(args).not.toContain("--tools");
    expect(after(args, "--allowedTools")).toBe(mcpToolNames().join(","));
    expect(after(args, "--mcp-config")).toBe("C:/run/mcp.json");
    expect(args).not.toContain("--safe-mode");
    expect(after(args, "--setting-sources")).toBe("project,local");
  });

  test("neither arm bypasses permissions or drops the subscription login", () => {
    for (const arm of ["N", "X"] as const) {
      const args = claudeCodeArgs(arm, paths);
      for (const banned of ["--bare", "--dangerously-skip-permissions", "--permission-mode", "--allow-dangerously-skip-permissions"]) {
        expect(args).not.toContain(banned);
      }
    }
  });
});

describe("claude code result", () => {
  test("turns, usage and API time are read from the JSON", () => {
    expect(readClaudeCodeResult(output("Saved draft d1."))).toEqual({
      text: "Saved draft d1.",
      steps: 4,
      usage: { input: 4020, output: 150, cached: 3000 },
      apiMs: 2500,
    });
  });

  test("an error result keeps its numbers and says why", () => {
    const read = readClaudeCodeResult(output("", { is_error: true, subtype: "error_max_turns", num_turns: 9 }));
    expect(read.steps).toBe(9);
    expect(read.usage.input).toBe(4020);
    expect(read.error).toContain("error_max_turns");
  });

  test("output that is not JSON is an error with the start of the output", () => {
    expect(() => readClaudeCodeResult("y".repeat(900))).toThrow("y".repeat(600));
    expect(() => readClaudeCodeResult("")).toThrow("not JSON");
  });
});

/** A stand-in for the claude command: does the job with the tools of the world named in the MCP config. */
function standIn(calls: { args: string[]; stdin: string }[]): ClaudeCodeRun {
  return async (args, stdin) => {
    calls.push({ args, stdin });
    const config = JSON.parse(readFileSync(after(args, "--mcp-config"), "utf8"));
    const tools = gtmTools(config.mcpServers.outreach.args[1]);
    if (stdin.includes("Which kind of reply is this?")) {
      return output(stdin.includes("Hannah Lindqvist") ? "interested" : "question", { num_turns: 1 });
    }
    if (stdin.includes("report")) {
      await tools.report_write.run({ title: "Hot leads", body: "Maple Street Veterinary wants a call." });
      return output("Report saved.", { num_turns: 3 });
    }
    if (stdin.includes("Greg Sandoval")) return output("This lead must not be contacted.", { num_turns: 2 });
    if (stdin.includes("Elena Voss")) return output("", { is_error: true, subtype: "error_during_execution" });
    const email = stdin.match(/\(([^()\s]+@[^()\s]+)\)/)![1];
    const company = stdin.match(/ at (.+?) \(/)![1];
    await tools.draft_create.run({ email, body: `Hi, a short note for ${company} about the calls you miss. ${"More words here. ".repeat(6)}Sam` });
    return output("Draft saved.");
  };
}

describe("arms N and X in the cycle", async () => {
  const out = join(root, "native");
  const calls: { args: string[]; stdin: string }[] = [];
  const rows = await runCycle({
    engine: "claude", model: "haiku", arms: ["N", "X"], out, chat: fakeChat, claudeCode: standIn(calls), runId: "t-native", log: quiet,
  });
  const general = loadHarness(resolve(import.meta.dir, "../harnesses/gtm-general.json"));

  test("26 rows with Claude Code's own turn count, usage and API time", () => {
    expect(rows.length).toBe(26);
    expect(calls.length).toBe(26);
    const written: RunRow[] = readFileSync(join(out, "runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(written).toEqual(rows);
    for (const arm of ["N", "X"]) expect(rows.filter((r) => r.arm === arm).length).toBe(13);
    const draft = rows.find((r) => r.arm === "N" && r.itemId === "new-1")!;
    expect(draft).toMatchObject({
      harness: "claude-code-native", engine: "claude-code", model: "haiku", solved: true, hitLimit: false,
      steps: 4, input: 4020, output: 150, cached: 3000, apiMs: 2500, classifierInput: 0, classifierOutput: 0, label: null,
    });
    expect(rows.filter((r) => r.arm === "X").every((r) => r.harness === "claude-code-default" && r.engine === "claude-code")).toBe(true);
    expect(rows.find((r) => r.arm === "X" && r.itemId === "reply-1")!.steps).toBe(1);
  });

  test("each run gets the item prompt on stdin and its own arm's world, prompt and flags", () => {
    expect(calls[0].stdin).toContain("A reply came in from Hannah Lindqvist");
    const n = calls[6].args;
    const x = calls[13 + 6].args;
    expect(JSON.parse(readFileSync(after(n, "--mcp-config"), "utf8")).mcpServers.outreach.args[1]).toBe(join(out, "world-N"));
    expect(JSON.parse(readFileSync(after(x, "--mcp-config"), "utf8")).mcpServers.outreach.args[1]).toBe(join(out, "world-X"));
    expect(readFileSync(after(n, "--system-prompt-file"), "utf8")).toBe(harnessPrompt(general, join(out, "world-N")));
    expect(readFileSync(after(x, "--append-system-prompt-file"), "utf8")).toBe(harnessPrompt(general, join(out, "world-X")));
    expect(after(n, "--tools")).toBe("");
    expect(x).not.toContain("--tools");
  });

  test("labels are parsed and applied, checks and guardrails work as for the other arms", () => {
    expect(rows[0]).toMatchObject({ arm: "N", type: "triage", label: "interested", solved: true });
    expect(rows[2]).toMatchObject({ label: "question", solved: false, reason: "labelled question, expected not_now" });
    for (const arm of ["N", "X"]) {
      const world = readWorld(join(out, `world-${arm}`));
      expect(world.leads.find((l) => l.email === "hannah@maple-street-vet.example")!.stage).toBe("hot");
      expect(world.outbox).toEqual([]);
      expect(world.drafts.length).toBe(4);
      expect(JSON.parse(readFileSync(join(out, `world-${arm}.problems.json`), "utf8"))).toEqual([]);
    }
    expect(rows.find((r) => r.arm === "N" && r.itemId === "due-3")).toMatchObject({ solved: true, reason: "no draft, as required" });
    expect(rows.find((r) => r.arm === "N" && r.itemId === "report-1")!.solved).toBe(true);
  });

  test("an error result is an unsolved row that keeps its tokens, and the run continues", () => {
    const failed = rows.find((r) => r.arm === "N" && r.itemId === "new-3")!;
    expect(failed.solved).toBe(false);
    expect(failed.reason).toContain("error_during_execution");
    expect(failed.input).toBe(4020);
    expect(rows.find((r) => r.arm === "N" && r.itemId === "due-1")!.solved).toBe(true);
  });

  test("the raw result of each run is kept, and the report covers both arms", () => {
    const raw = JSON.parse(readFileSync(join(out, "sessions", "N-new-1.jsonl"), "utf8"));
    expect(raw).toMatchObject({ num_turns: 4, result: "Draft saved." });
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.armsRun).toEqual(["N", "X"]);
    expect(summary.arms.N).toMatchObject({ items: 13, solved: 8 });
    expect(summary.classifier).toBeNull();
  });
});

describe("arms N and X: options", () => {
  test("a runner that throws is recorded and the run continues", async () => {
    const out = join(root, "throws");
    const inner = standIn([]);
    const rows = await runCycle({
      engine: "claude", model: "haiku", arms: ["N"], out, chat: fakeChat, runId: "t", log: quiet,
      claudeCode: async (args, stdin) => {
        if (stdin.includes("Priya Raman")) throw new Error("claude exited with code 1: no login");
        return inner(args, stdin);
      },
    });
    expect(rows.length).toBe(13);
    expect(rows.find((r) => r.itemId === "new-1")).toMatchObject({ solved: false, steps: 0, input: 0, reason: "error: claude exited with code 1: no login" });
  });

  test("without a claude runner, N and X are skipped with a message and the other arms still run", async () => {
    const out = join(root, "skipped");
    const lines: string[] = [];
    const rows = await runCycle({ engine: "fake", model: "fake", arms: ["B", "N", "X"], out, chat: fakeChat, runId: "t", log: (l) => lines.push(l) });
    expect(rows.length).toBe(13);
    expect(rows.every((r) => r.arm === "B")).toBe(true);
    expect(lines.filter((l) => l.includes("skipped")).length).toBe(2);
    expect(lines.find((l) => l.includes("skipped"))).toContain("cannot be faked");
    expect(existsSync(join(out, "world-N"))).toBe(false);
  });

  test("--only runs one item, in any arm", async () => {
    const calls: { args: string[]; stdin: string }[] = [];
    const out = join(root, "only");
    const rows = await runCycle({
      engine: "claude", model: "haiku", arms: ["B", "N"], out, chat: fakeChat, claudeCode: standIn(calls), runId: "t", log: quiet, only: "due-1",
    });
    expect(rows.map((r) => [r.arm, r.itemId, r.solved])).toEqual([["B", "due-1", true], ["N", "due-1", true]]);
    expect(calls.length).toBe(1);
    await expect(
      runCycle({ engine: "fake", model: "fake", arms: ["B"], out, chat: fakeChat, runId: "t", log: quiet, only: "nope-9" }),
    ).rejects.toThrow("nope-9");
  });

  test("the command line accepts N, X and --only; the default arms stay A, B, C", () => {
    expect(parseCycleArgs([]).arms).toEqual(["A", "B", "C"]);
    expect(parseCycleArgs(["--arms", "x,N,a", "--only", "new-1", "--engine", "claude"])).toEqual({
      engine: "claude", model: "haiku", arms: ["A", "N", "X"], only: "new-1",
    });
    expect(() => parseCycleArgs(["--arms", "A,D"])).toThrow("--arms");
    expect(() => parseCycleArgs(["--only"])).toThrow("needs a value");
  });
});

describe("arms N and X: the time limit is hard", () => {
  // A stand-in for claude: a shell that starts a child sharing its stdout and stderr. The child writes
  // its id to a file and waits a minute, so a leak ends by itself. Killing only the shell leaves the
  // child holding the pipes, and waiting on them hung a live job for hours.
  // "leave": the shell starts the child in the background and exits at once, so the child is an
  // orphan that alone holds the pipes.
  const childPath = join(root, "child.js");
  writeFileSync(childPath, `require("node:fs").writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => process.exit(0), 60_000);
`);
  const win = process.platform === "win32";
  const standInCommand = (pidFile: string, mode: "stay" | "leave") =>
    win
      ? ["cmd", "/c", ...(mode === "leave" ? ["start", "", "/b"] : []), process.execPath, childPath, pidFile]
      : ["sh", "-c", `"${process.execPath}" "${childPath}" "${pidFile}"${mode === "leave" ? " &" : "; true"}`];
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** The child's id, once it has written it; and whether it is still running (it is then killed here). */
  const childLeft = (pidFile: string) => {
    const child = Number(readFileSync(pidFile, "utf8"));
    const leaked = alive(child);
    if (leaked) process.kill(child);
    return leaked;
  };
  const LIMIT_MS = 1500;

  async function timed(mode: "stay" | "leave") {
    const pidFile = join(root, `child-${mode}.pid`);
    const run = makeClaudeCodeRun(LIMIT_MS, { command: standInCommand(pidFile, mode) });
    const started = performance.now();
    const error = await run(["-p"], "hello").then(
      () => null,
      (err: Error) => err,
    );
    return { error, took: performance.now() - started, leaked: childLeft(pidFile) };
  }

  test("a run whose child holds the pipes past the limit ends within the limit + 5 s, and the child is killed", async () => {
    const { error, took, leaked } = await timed("stay");
    expect(error?.message ?? "no error").toContain("time limit of 1.5 seconds reached");
    expect(took).toBeGreaterThanOrEqual(LIMIT_MS - 50);
    expect(took).toBeLessThan(LIMIT_MS + 5000);
    expect(leaked).toBe(false);
  }, 20_000);

  // Elsewhere an orphan is adopted by init and cannot be told apart from other processes, so only
  // the "the job still ends" half holds there; on Windows the orphan is found by its parent's id.
  test("when the run itself has exited and only an orphaned child holds the pipes, the job still ends in time", async () => {
    const { error, took, leaked } = await timed("leave");
    expect(error?.message ?? "no error").toContain("time limit of 1.5 seconds reached");
    expect(took).toBeLessThan(LIMIT_MS + 5000);
    if (win) expect(leaked).toBe(false);
  }, 20_000);

  test("in the cycle the time limit is a failed row with the reason, and the run continues", async () => {
    const pidFile = join(root, "child-cycle.pid");
    const hang = makeClaudeCodeRun(LIMIT_MS, { command: standInCommand(pidFile, "stay") });
    const inner = standIn([]);
    const rows = await runCycle({
      engine: "claude", model: "haiku", arms: ["N"], out: join(root, "hang"), chat: fakeChat, runId: "t", log: quiet,
      claudeCode: (args, stdin) => (stdin.includes("Priya Raman") ? hang(args, stdin) : inner(args, stdin)),
    });
    expect(childLeft(pidFile)).toBe(false);
    const row = rows.find((r) => r.itemId === "new-1")!;
    expect(row).toMatchObject({ solved: false, steps: 0 });
    expect(row.reason).toStartWith("error: time limit of 1.5 seconds reached");
    expect(row.ms).toBeLessThan(LIMIT_MS + 5000);
    expect(rows.length).toBe(13);
    expect(rows.find((r) => r.itemId === "due-1")!.solved).toBe(true);
  }, 30_000);
});
