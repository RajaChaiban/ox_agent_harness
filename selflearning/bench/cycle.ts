#!/usr/bin/env bun
// Runs one full outreach cycle per arm on a fresh simulated world and writes runs.jsonl, then the report.
//   bun bench/cycle.ts [--engine fake|claude] [--model haiku] [--arms A,B,C,N,X] [--only <itemId>] [--out results/<run-id>]
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Agent } from "../../ox-ts/src/agent";
import { claudeChat } from "../../ox-ts/src/claude-engine";
import type { Config } from "../../ox-ts/src/config";
import { EventLog } from "../../ox-ts/src/events";
import { harnessPrompt, loadHarness, type Harness } from "../../ox-ts/src/harness";
import { addUsage, zeroUsage, type ChatFn } from "../../ox-ts/src/llm";
import { applyLabel, parseLabel } from "../gtm/labels";
import { gtmTools } from "../gtm/tools";
import { seedWorld } from "../gtm/world";
import { checkItem, checkWorld, snapshot } from "./checks";
import {
  NATIVE_HARNESS,
  claudeCodeArgs,
  makeClaudeCodeRun,
  mcpConfig,
  readClaudeCodeResult,
  type ClaudeCodeRun,
  type NativeArm,
} from "./claude-code";
import { classify } from "./classify";
import { fakeChat } from "./fake-engine";
import { buildItems, type Item, type ItemType } from "./items";
import { buildReport } from "./report";

export type Arm = "A" | "B" | "C" | "N" | "X";
const ARMS: Arm[] = ["A", "B", "C", "N", "X"];
const DEFAULT_ARMS: Arm[] = ["A", "B", "C"];
const isNative = (arm: Arm): arm is NativeArm => arm === "N" || arm === "X";
const SMALL: ItemType[] = ["triage", "first_touch", "follow_up", "report"];
const TURN_LIMIT_MS = 5 * 60_000;

/** One line of runs.jsonl. */
export interface RunRow {
  runId: string;
  arm: Arm;
  itemId: string;
  type: ItemType;
  /** The harness the item ran in. In arm C this is what the classifier chose. */
  harness: string;
  /** The label parsed from the answer, for reply items. */
  label: string | null;
  solved: boolean;
  reason: string;
  hitLimit: boolean;
  steps: number;
  input: number;
  output: number;
  cached: number;
  classifierInput: number;
  classifierOutput: number;
  /** Wall and API time for the item, including the classifier's call in arm C. */
  ms: number;
  apiMs: number;
  model: string;
  engine: string;
  at: string;
}

export interface CycleOptions {
  engine: string;
  model: string;
  arms: Arm[];
  /** Run folder. Earlier results in it are replaced. */
  out: string;
  chat: ChatFn;
  runId?: string;
  log?: (line: string) => void;
  /** A turn may not start a new step after this long. */
  turnLimitMs?: number;
  /** Runs the claude command for arms N and X. Without it those arms are skipped. */
  claudeCode?: ClaudeCodeRun;
  /** Run only the item with this id, in each arm. */
  only?: string;
}

const HARNESS_DIR = resolve(import.meta.dir, "../harnesses");
const harnessFile = (name: string) => loadHarness(join(HARNESS_DIR, `${name}.json`));

/**
 * Arm A: one general harness for every item.
 * Arm B: the small harness for the item's type, given by the runner.
 * Arm C: the small harness a classifier picks; the general one when it answers "other".
 * Arm N: Claude Code's own loop with the general harness prompt and only the outreach tools.
 * Arm X: Claude Code's own loop with its default prompt and tools, the general prompt appended.
 */
export async function runCycle(opts: CycleOptions): Promise<RunRow[]> {
  const out = resolve(opts.out);
  const runId = opts.runId ?? new Date().toISOString().replace(/[:.]/g, "-");
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const limit = opts.turnLimitMs ?? TURN_LIMIT_MS;
  const cfg: Config = { baseUrl: "", model: opts.model, keySource: "none", mode: "full-access" };

  const general = harnessFile("gtm-general");
  const small = Object.fromEntries(SMALL.map((name) => [name, harnessFile(name)])) as Record<ItemType, Harness>;

  // Start clean, so a folder never mixes two runs.
  mkdirSync(out, { recursive: true });
  rmSync(join(out, "sessions"), { recursive: true, force: true });
  for (const arm of ARMS) {
    rmSync(join(out, `world-${arm}`), { recursive: true, force: true });
    rmSync(join(out, `world-${arm}.problems.json`), { force: true });
    rmSync(join(out, `claude-code-${arm}`), { recursive: true, force: true });
  }
  const runsPath = join(out, "runs.jsonl");
  writeFileSync(runsPath, "");

  const rows: RunRow[] = [];
  for (const arm of opts.arms) {
    if (isNative(arm) && !opts.claudeCode) {
      log(`${arm} skipped: this arm is Claude Code's own loop and cannot be faked; run it with --engine claude`);
      continue;
    }
    const worldDir = join(out, `world-${arm}`);
    seedWorld(worldDir);
    // Reply items come first, so the report item sees the stages their labels set.
    let items = buildItems(worldDir);
    if (opts.only) {
      items = items.filter((i) => i.id === opts.only);
      if (!items.length) throw new Error(`no item with the id '${opts.only}'`);
    }

    // Arms N and X: the tool server's config and the prompt, written once per arm.
    const nativeDir = join(out, `claude-code-${arm}`);
    if (isNative(arm)) {
      rmSync(nativeDir, { recursive: true, force: true });
      mkdirSync(nativeDir, { recursive: true });
      writeFileSync(join(nativeDir, "mcp.json"), JSON.stringify(mcpConfig(worldDir), null, 2));
      writeFileSync(join(nativeDir, "system.txt"), harnessPrompt(general, worldDir));
    }

    for (const item of items) {
      const row = isNative(arm) ? await runNativeItem(item, arm) : await runItem(item, arm);
      rows.push(row);
      appendFileSync(runsPath, JSON.stringify(row) + "\n");
      log(
        `${arm} ${item.id.padEnd(9)} ${row.harness.padEnd(12)} ${row.solved ? "solved" : "FAILED"}  ` +
          `${row.steps} step(s)  ${row.input + row.output + row.classifierInput + row.classifierOutput} tokens  ` +
          `${(row.ms / 1000).toFixed(1)}s  ${row.reason}`,
      );
    }

    const problems = checkWorld(worldDir);
    writeFileSync(join(out, `world-${arm}.problems.json`), JSON.stringify(problems, null, 2) + "\n");
    if (problems.length) log(`${arm} guardrail problems: ${problems.join("; ")}`);

    /** Check the answer, and for a reply item apply its label, right or wrong: later items live with it. */
    function settle(row: RunRow, item: Item, before: ReturnType<typeof snapshot>, answer: string): void {
      const check = checkItem(item, worldDir, before, answer);
      row.solved = check.solved;
      row.reason = check.reason;
      if (item.type === "triage") {
        row.label = parseLabel(answer);
        if (row.label && item.leadEmail) applyLabel(worldDir, item.leadEmail, row.label);
      }
    }

    function blankRow(item: Item, harness: string, engine: string): RunRow {
      return {
        runId,
        arm,
        itemId: item.id,
        type: item.type,
        harness,
        label: null,
        solved: false,
        reason: "",
        hitLimit: false,
        steps: 0,
        input: 0,
        output: 0,
        cached: 0,
        classifierInput: 0,
        classifierOutput: 0,
        ms: 0,
        apiMs: 0,
        model: opts.model,
        engine,
        at: new Date().toISOString(),
      };
    }

    /** One item through Claude Code's own loop: one process, the item prompt on stdin. */
    async function runNativeItem(item: Item, arm: NativeArm): Promise<RunRow> {
      const started = performance.now();
      const before = snapshot(worldDir);
      const row = blankRow(item, NATIVE_HARNESS[arm], "claude-code");
      try {
        const args = claudeCodeArgs(arm, {
          model: opts.model,
          mcpConfigPath: join(nativeDir, "mcp.json"),
          promptPath: join(nativeDir, "system.txt"),
        });
        const stdout = await opts.claudeCode!(args, item.prompt);
        // Claude Code keeps no session here, so its raw result is what there is to look at afterwards.
        mkdirSync(join(out, "sessions"), { recursive: true });
        writeFileSync(join(out, "sessions", `${arm}-${item.id}.jsonl`), stdout.trim() + "\n");
        const result = readClaudeCodeResult(stdout);
        row.steps = result.steps;
        row.input = result.usage.input;
        row.output = result.usage.output;
        row.cached = result.usage.cached;
        row.apiMs = Math.round(result.apiMs);
        if (result.error) row.reason = `error: ${result.error}`;
        else settle(row, item, before, result.text);
      } catch (err) {
        row.reason = `error: ${(err as Error).message}`;
      }
      row.ms = Math.round(performance.now() - started);
      return row;
    }

    async function runItem(item: Item, arm: Arm): Promise<RunRow> {
      const started = performance.now();
      const deadline = Date.now() + limit;
      const before = snapshot(worldDir);
      // Counted here, call by call, so a turn that fails half-way still reports what it used.
      const meter = { steps: 0, usage: zeroUsage(), apiMs: 0 };
      const metered: ChatFn = async (c, messages, tools, onText) => {
        // Checked between steps, never by abandoning a call: two model processes must not overlap.
        if (Date.now() > deadline) throw new Error(`time limit of ${limit / 1000} seconds reached`);
        const reply = await opts.chat(c, messages, tools, onText);
        meter.steps += 1;
        addUsage(meter.usage, reply.usage);
        meter.apiMs += reply.apiMs ?? 0;
        return reply;
      };

      const row = blankRow(item, arm === "A" ? general.name : small[item.type].name, opts.engine);
      let classifierApiMs = 0;

      try {
        let harness = arm === "A" ? general : small[item.type];
        if (arm === "C") {
          const picked = await classify(opts.chat, cfg, Object.values(small), item.prompt);
          row.classifierInput = picked.usage.input;
          row.classifierOutput = picked.usage.output;
          classifierApiMs = picked.apiMs;
          harness = small[picked.label as ItemType] ?? general;
          row.harness = harness.name;
        }

        const agent = new Agent({
          cfg,
          cwd: worldDir,
          log: new EventLog(join(out, "sessions", `${arm}-${item.id}.jsonl`)),
          show: false,
          harness,
          chat: metered,
          extraTools: gtmTools(worldDir),
        });
        const result = await agent.runTurn(item.prompt);
        row.hitLimit = result.hitLimit;

        settle(row, item, before, result.text);
      } catch (err) {
        row.solved = false;
        row.reason = `error: ${(err as Error).message}`;
      }

      row.steps = meter.steps;
      row.input = meter.usage.input;
      row.output = meter.usage.output;
      row.cached = meter.usage.cached;
      row.apiMs = Math.round(meter.apiMs + classifierApiMs);
      row.ms = Math.round(performance.now() - started);
      return row;
    }
  }

  buildReport(out);
  return rows;
}

export interface CycleArgs {
  engine: "fake" | "claude";
  model: string;
  arms: Arm[];
  out?: string;
  only?: string;
}

export function parseCycleArgs(argv: string[]): CycleArgs {
  const args: CycleArgs = { engine: "fake", model: "haiku", arms: [...DEFAULT_ARMS] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!["--engine", "--model", "--arms", "--out", "--only"].includes(flag)) throw new Error(`unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--engine") {
      if (value !== "fake" && value !== "claude") throw new Error("--engine must be fake or claude");
      args.engine = value;
    } else if (flag === "--model") args.model = value;
    else if (flag === "--out") args.out = value;
    else if (flag === "--only") args.only = value;
    else {
      const wanted = value.split(",").map((a) => a.trim().toUpperCase());
      if (!wanted.length || wanted.some((a) => !ARMS.includes(a as Arm))) throw new Error("--arms must be a list of A, B, C, N and X");
      args.arms = ARMS.filter((a) => wanted.includes(a));
    }
  }
  return args;
}

if (import.meta.main) {
  let args: CycleArgs;
  try {
    args = parseCycleArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`cycle: ${(err as Error).message}\n`);
    process.exit(2);
  }
  const runId = `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${args.engine}`;
  const out = resolve(args.out ?? join(import.meta.dir, "..", "results", runId));
  try {
    const rows = await runCycle({
      engine: args.engine,
      model: args.engine === "fake" ? "fake" : args.model,
      arms: args.arms,
      out,
      chat: args.engine === "claude" ? claudeChat : fakeChat,
      // Arms N and X need the real command; with the fake engine they are skipped.
      claudeCode: args.engine === "claude" ? makeClaudeCodeRun(TURN_LIMIT_MS) : undefined,
      only: args.only,
      runId,
    });
    const solved = rows.filter((r) => r.solved).length;
    process.stderr.write(`${rows.length} rows, ${solved} solved\n`);
    console.log(join(out, "report.html"));
    // Every item writes a row, even one whose engine failed. Getting here means every planned
    // row was written, so the run succeeded whatever the solve rate.
    process.exit(0);
  } catch (err) {
    process.stderr.write(`cycle: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
