#!/usr/bin/env bun
// Runs one full outreach cycle per arm on a fresh simulated world and writes runs.jsonl, then the report.
//   bun bench/cycle.ts [--engine fake|claude] [--model haiku] [--arms A,B,C] [--out results/<run-id>]
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Agent } from "../../ox-ts/src/agent";
import { claudeChat } from "../../ox-ts/src/claude-engine";
import type { Config } from "../../ox-ts/src/config";
import { EventLog } from "../../ox-ts/src/events";
import { loadHarness, type Harness } from "../../ox-ts/src/harness";
import { addUsage, zeroUsage, type ChatFn } from "../../ox-ts/src/llm";
import { applyLabel, parseLabel } from "../gtm/labels";
import { gtmTools } from "../gtm/tools";
import { seedWorld } from "../gtm/world";
import { checkItem, checkWorld, snapshot } from "./checks";
import { classify } from "./classify";
import { fakeChat } from "./fake-engine";
import { buildItems, type Item, type ItemType } from "./items";
import { buildReport } from "./report";

export type Arm = "A" | "B" | "C";
const ARMS: Arm[] = ["A", "B", "C"];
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
}

const HARNESS_DIR = resolve(import.meta.dir, "../harnesses");
const harnessFile = (name: string) => loadHarness(join(HARNESS_DIR, `${name}.json`));

/**
 * Arm A: one general harness for every item.
 * Arm B: the small harness for the item's type, given by the runner.
 * Arm C: the small harness a classifier picks; the general one when it answers "other".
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
  }
  const runsPath = join(out, "runs.jsonl");
  writeFileSync(runsPath, "");

  const rows: RunRow[] = [];
  for (const arm of opts.arms) {
    const worldDir = join(out, `world-${arm}`);
    seedWorld(worldDir);
    // Reply items come first, so the report item sees the stages their labels set.
    const items = buildItems(worldDir);

    for (const item of items) {
      const row = await runItem(item, arm);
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

      const row: RunRow = {
        runId,
        arm,
        itemId: item.id,
        type: item.type,
        harness: arm === "A" ? general.name : small[item.type].name,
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
        engine: opts.engine,
        at: new Date().toISOString(),
      };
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

        const check = checkItem(item, worldDir, before, result.text);
        row.solved = check.solved;
        row.reason = check.reason;
        if (item.type === "triage") {
          // The label is applied as given, right or wrong: later items live with what this one decided.
          row.label = parseLabel(result.text);
          if (row.label && item.leadEmail) applyLabel(worldDir, item.leadEmail, row.label);
        }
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
}

export function parseCycleArgs(argv: string[]): CycleArgs {
  const args: CycleArgs = { engine: "fake", model: "haiku", arms: [...ARMS] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!["--engine", "--model", "--arms", "--out"].includes(flag)) throw new Error(`unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--engine") {
      if (value !== "fake" && value !== "claude") throw new Error("--engine must be fake or claude");
      args.engine = value;
    } else if (flag === "--model") args.model = value;
    else if (flag === "--out") args.out = value;
    else {
      const wanted = value.split(",").map((a) => a.trim().toUpperCase());
      if (!wanted.length || wanted.some((a) => !ARMS.includes(a as Arm))) throw new Error("--arms must be a list of A, B and C");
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
