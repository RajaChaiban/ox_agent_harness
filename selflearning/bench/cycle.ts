#!/usr/bin/env bun
// Runs full outreach cycles per arm on fresh simulated worlds and writes runs.jsonl, then the report.
//   bun bench/cycle.ts [--engine fake|claude] [--model haiku] [--arms A,B,C,N,X] [--only <itemId>]
//                      [--world train|holdout] [--repeats <n>] [--harness-dir <dir>] [--out results/<run-id>]
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeChat } from "../../ox-ts/src/claude-engine";
import type { Config } from "../../ox-ts/src/config";
import { harnessPrompt } from "../../ox-ts/src/harness";
import type { ChatFn } from "../../ox-ts/src/llm";
import { WORLD_NAMES, seedWorld, type WorldName } from "../gtm/world";
import { checkWorld, snapshot } from "./checks";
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
import { blankRow, loadHarnesses, runOxJob, settle, type Arm, type RowBase, type RunRow } from "./job";
import { buildReport } from "./report";

export type { Arm, RunRow } from "./job";

const ARMS: Arm[] = ["A", "B", "C", "N", "X"];
const DEFAULT_ARMS: Arm[] = ["A", "B", "C"];
const isNative = (arm: Arm): arm is NativeArm => arm === "N" || arm === "X";
export const TURN_LIMIT_MS = 5 * 60_000;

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
  /** Which seed to run on. Default train. */
  world?: WorldName;
  /** How many times each arm runs the whole cycle, each on a fresh world. Default 1. */
  repeats?: number;
  /** A folder whose harness files replace the hand-written ones of the same name. */
  harnessDir?: string;
}

/** Repeat 1 keeps the plain names; later repeats get a suffix. */
export const repeatTag = (repeat: number) => (repeat > 1 ? `-r${repeat}` : "");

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
  const world = opts.world ?? "train";
  const repeats = opts.repeats ?? 1;
  const cfg: Config = { baseUrl: "", model: opts.model, keySource: "none", mode: "full-access" };
  const { general, small } = loadHarnesses(opts.harnessDir);

  // Start clean, so a folder never mixes two runs.
  mkdirSync(out, { recursive: true });
  rmSync(join(out, "sessions"), { recursive: true, force: true });
  for (const entry of readdirSync(out)) {
    if (/^(world|claude-code)-[ABCNX](-r\d+)?(\.problems\.json)?$/.test(entry)) rmSync(join(out, entry), { recursive: true, force: true });
  }
  const runsPath = join(out, "runs.jsonl");
  writeFileSync(runsPath, "");

  const rows: RunRow[] = [];
  for (const arm of opts.arms) {
    if (isNative(arm) && !opts.claudeCode) {
      log(`${arm} skipped: this arm is Claude Code's own loop and cannot be faked; run it with --engine claude`);
      continue;
    }
    for (let repeat = 1; repeat <= repeats; repeat++) await runArm(arm, repeat);
  }

  async function runArm(arm: Arm, repeat: number): Promise<void> {
    const tag = repeatTag(repeat);
    const base: RowBase = { runId, arm, world, repeat, model: opts.model, engine: opts.engine };
    const worldDir = join(out, `world-${arm}${tag}`);
    seedWorld(worldDir, world);
    // Reply items come first, so the report item sees the stages their labels set.
    let items = buildItems(worldDir);
    if (opts.only) {
      items = items.filter((i) => i.id === opts.only);
      if (!items.length) throw new Error(`no item with the id '${opts.only}'`);
    }

    // Arms N and X: the tool server's config and the prompt, written once per world.
    const nativeDir = join(out, `claude-code-${arm}${tag}`);
    if (isNative(arm)) {
      mkdirSync(nativeDir, { recursive: true });
      writeFileSync(join(nativeDir, "mcp.json"), JSON.stringify(mcpConfig(worldDir), null, 2));
      writeFileSync(join(nativeDir, "system.txt"), harnessPrompt(general, worldDir));
    }

    for (const item of items) {
      const row = isNative(arm) ? await runNativeItem(item, arm) : await runItem(item);
      rows.push(row);
      appendFileSync(runsPath, JSON.stringify(row) + "\n");
      log(
        `${arm}${tag} ${item.id.padEnd(9)} ${row.harness.padEnd(12)} ${row.solved ? "solved" : "FAILED"}  ` +
          `${row.steps} step(s)  ${row.input + row.output + row.classifierInput + row.classifierOutput} tokens  ` +
          `${(row.ms / 1000).toFixed(1)}s  ${row.reason}`,
      );
    }

    const problems = checkWorld(worldDir, world);
    writeFileSync(join(out, `world-${arm}${tag}.problems.json`), JSON.stringify(problems, null, 2) + "\n");
    if (problems.length) log(`${arm}${tag} guardrail problems: ${problems.join("; ")}`);

    /** One item through Claude Code's own loop: one process, the item prompt on stdin. */
    async function runNativeItem(item: Item, native: NativeArm): Promise<RunRow> {
      const started = performance.now();
      const before = snapshot(worldDir);
      const row = blankRow({ ...base, engine: "claude-code" }, item, { name: NATIVE_HARNESS[native], version: general.version });
      try {
        const args = claudeCodeArgs(native, {
          model: opts.model,
          mcpConfigPath: join(nativeDir, "mcp.json"),
          promptPath: join(nativeDir, "system.txt"),
        });
        const stdout = await opts.claudeCode!(args, item.prompt);
        // Claude Code keeps no session here, so its raw result is what there is to look at afterwards.
        mkdirSync(join(out, "sessions"), { recursive: true });
        writeFileSync(join(out, "sessions", `${arm}-${item.id}${tag}.jsonl`), stdout.trim() + "\n");
        const result = readClaudeCodeResult(stdout);
        row.steps = result.steps;
        row.input = result.usage.input;
        row.output = result.usage.output;
        row.cached = result.usage.cached;
        row.apiMs = Math.round(result.apiMs);
        if (result.error) row.reason = `error: ${result.error}`;
        else settle(row, item, worldDir, before, result.text);
      } catch (err) {
        row.reason = `error: ${(err as Error).message}`;
      }
      row.ms = Math.round(performance.now() - started);
      return row;
    }

    async function runItem(item: Item): Promise<RunRow> {
      const started = performance.now();
      let harness = arm === "A" ? general : small[item.type];
      const row = blankRow(base, item, harness);
      let classifierApiMs = 0;
      if (arm === "C") {
        try {
          const picked = await classify(opts.chat, cfg, Object.values(small), item.prompt);
          row.classifierInput = picked.usage.input;
          row.classifierOutput = picked.usage.output;
          classifierApiMs = picked.apiMs;
          harness = small[picked.label as ItemType] ?? general;
          row.harness = harness.name;
          row.harnessVersion = harness.version;
        } catch (err) {
          row.reason = `error: ${(err as Error).message}`;
          row.ms = Math.round(performance.now() - started);
          return row;
        }
      }
      await runOxJob(row, {
        item,
        worldDir,
        harness,
        chat: opts.chat,
        cfg,
        sessionPath: join(out, "sessions", `${arm}-${item.id}${tag}.jsonl`),
        limitMs: limit,
      });
      row.apiMs = Math.round(row.apiMs + classifierApiMs);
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
  world?: WorldName;
  repeats?: number;
  harnessDir?: string;
}

const FLAGS = ["--engine", "--model", "--arms", "--out", "--only", "--world", "--repeats", "--harness-dir"];

export function parseCycleArgs(argv: string[]): CycleArgs {
  const args: CycleArgs = { engine: "fake", model: "haiku", arms: [...DEFAULT_ARMS] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!FLAGS.includes(flag)) throw new Error(`unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--engine") {
      if (value !== "fake" && value !== "claude") throw new Error("--engine must be fake or claude");
      args.engine = value;
    } else if (flag === "--model") args.model = value;
    else if (flag === "--out") args.out = value;
    else if (flag === "--only") args.only = value;
    else if (flag === "--harness-dir") args.harnessDir = value;
    else if (flag === "--world") {
      if (!WORLD_NAMES.includes(value as WorldName)) throw new Error("--world must be train or holdout");
      args.world = value as WorldName;
    } else if (flag === "--repeats") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new Error("--repeats must be a whole number, 1 or more");
      args.repeats = n;
    } else {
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
      world: args.world,
      repeats: args.repeats,
      harnessDir: args.harnessDir,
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
