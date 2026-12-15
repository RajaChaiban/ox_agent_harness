#!/usr/bin/env bun
// Runs full outreach cycles per arm on fresh simulated worlds and writes runs.jsonl, then the report.
//   bun bench/cycle.ts [--engine fake|claude|claude-session] [--model haiku] [--arms A,B,C,F,N,X] [--only <itemId>]
//                      [--world train|holdout] [--repeats <n>] [--harness-dir <dir>] [--concurrency <n>]
//                      [--out results/<run-id>]
import { appendFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { join, resolve } from "node:path";
import { claudeChat } from "../../ox-ts/src/claude-engine";
import { claudeSession } from "../../ox-ts/src/claude-session";
import type { Config } from "../../ox-ts/src/config";
import { harnessPrompt, type Harness } from "../../ox-ts/src/harness";
import type { ChatFn } from "../../ox-ts/src/llm";
import { worldLock } from "../gtm/lock";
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
import { blankRow, loadFastHarnesses, loadHarnesses, runOxJob, settle, type Arm, type RowBase, type RunRow } from "./job";
import { buildReport } from "./report";

export type { Arm, RunRow } from "./job";

const ARMS: Arm[] = ["A", "B", "C", "F", "N", "X"];
const DEFAULT_ARMS: Arm[] = ["A", "B", "C"];
const ENGINES = ["fake", "claude", "claude-session"] as const;
const isNative = (arm: Arm): arm is NativeArm => arm === "N" || arm === "X";
export const TURN_LIMIT_MS = 5 * 60_000;
/** Below this much free memory the cycle runs one job at a time, whatever was asked. */
export const MIN_FREE_BYTES_FOR_PARALLEL = 1.5 * 1024 ** 3;

/** An engine; one with close() holds a process and is closed when its job ends. */
export type JobChat = ChatFn & { close?: () => void };

export interface CycleOptions {
  engine: string;
  model: string;
  arms: Arm[];
  /** Run folder. Earlier results in it are replaced. */
  out: string;
  /** One engine shared by every job (the fake and the one-shot claude engine). */
  chat?: ChatFn;
  /** A fresh engine per job, for engines that hold a process (claude-session). Wins over `chat`. */
  newChat?: () => JobChat;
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
  /** Jobs of one cycle that may run at once, for ox's arms. The report job always runs last. Default 1. */
  concurrency?: number;
  /** Free memory in bytes; a test can pretend. Defaults to the machine's. */
  freeMemory?: () => number;
}

/** Repeat 1 keeps the plain names; later repeats get a suffix. */
export const repeatTag = (repeat: number) => (repeat > 1 ? `-r${repeat}` : "");

/** Run `work` on every index, at most `limit` at a time. */
async function inPool(count: number, limit: number, work: (i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < count) await work(next++);
  };
  await Promise.all(Array.from({ length: Math.min(limit, count) }, lane));
}

/**
 * Arm A: one general harness for every item.
 * Arm B: the small harness for the item's type, given by the runner.
 * Arm C: the small harness a classifier picks; the general one when it answers "other".
 * Arm F: the small harness for the type from harnesses-fast/, given by the runner, with the read
 *        tools' results fetched in code and put in the prompt.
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
  const fast = opts.arms.includes("F") ? loadFastHarnesses() : undefined;
  if (!opts.chat && !opts.newChat) throw new Error("runCycle needs an engine: chat or newChat");
  const jobChat = (): JobChat => opts.newChat?.() ?? opts.chat!;

  // Several model processes at once need memory; with too little, run one job at a time.
  let concurrency = opts.concurrency ?? 1;
  const free = (opts.freeMemory ?? freemem)();
  log(`free memory: ${(free / 1024 ** 3).toFixed(1)} GB`);
  if (concurrency > 1 && free < MIN_FREE_BYTES_FOR_PARALLEL) {
    log(`concurrency lowered from ${concurrency} to 1: less than 1.5 GB of memory is free`);
    concurrency = 1;
  }

  // Start clean, so a folder never mixes two runs.
  mkdirSync(out, { recursive: true });
  rmSync(join(out, "sessions"), { recursive: true, force: true });
  for (const entry of readdirSync(out)) {
    if (/^(world|claude-code)-[ABCFNX](-r\d+)?(\.problems\.json)?$/.test(entry)) rmSync(join(out, entry), { recursive: true, force: true });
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
    // Claude Code's own loop is never run in parallel.
    const lanes = isNative(arm) ? 1 : concurrency;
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

    // Rows are written in item order, whatever order parallel jobs finish in.
    const done: (RunRow | undefined)[] = new Array(items.length);
    let written = 0;
    const finish = (i: number, row: RunRow) => {
      done[i] = row;
      log(
        `${arm}${tag} ${items[i].id.padEnd(9)} ${row.harness.padEnd(12)} ${row.solved ? "solved" : "FAILED"}  ` +
          `${row.steps} step(s)  ${row.input + row.output + row.classifierInput + row.classifierOutput} tokens  ` +
          `${(row.ms / 1000).toFixed(1)}s  ${row.reason}`,
      );
      while (written < items.length && done[written]) {
        const next = done[written++]!;
        rows.push(next);
        appendFileSync(runsPath, JSON.stringify(next) + "\n");
      }
    };
    const runOne = async (i: number) => {
      const item = items[i];
      const row = isNative(arm) ? await runNativeItem(item, arm) : await runItem(item);
      row.concurrency = lanes;
      finish(i, row);
    };

    // Every job but the report runs up to `lanes` at a time; the report reads what they left, so it runs last.
    const firstPass = items.flatMap((item, i) => (item.type === "report" ? [] : [i]));
    const lastPass = items.flatMap((item, i) => (item.type === "report" ? [i] : []));
    await inPool(firstPass.length, lanes, (k) => runOne(firstPass[k]));
    for (const i of lastPass) await runOne(i);

    const problems = checkWorld(worldDir, world);
    writeFileSync(join(out, `world-${arm}${tag}.problems.json`), JSON.stringify(problems, null, 2) + "\n");
    if (problems.length) log(`${arm}${tag} guardrail problems: ${problems.join("; ")}`);

    /** One item through Claude Code's own loop: one process, the item prompt on stdin. */
    async function runNativeItem(item: Item, native: NativeArm): Promise<RunRow> {
      const started = performance.now();
      const before = await worldLock(worldDir).run(() => snapshot(worldDir));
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
        else await settle(row, item, worldDir, before, result.text);
      } catch (err) {
        row.reason = `error: ${(err as Error).message}`;
      }
      row.ms = Math.round(performance.now() - started);
      return row;
    }

    async function runItem(item: Item): Promise<RunRow> {
      const started = performance.now();
      let harness: Harness = arm === "A" ? general : arm === "F" ? fast![item.type] : small[item.type];
      const row = blankRow(base, item, harness);
      let classifierApiMs = 0;
      if (arm === "C") {
        const chat = jobChat();
        try {
          const picked = await classify(chat, cfg, Object.values(small), item.prompt);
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
        } finally {
          chat.close?.();
        }
      }
      await runOxJob(row, {
        item,
        worldDir,
        harness,
        chat: jobChat(),
        cfg,
        sessionPath: join(out, "sessions", `${arm}-${item.id}${tag}.jsonl`),
        limitMs: limit,
        prefetch: arm === "F",
        requireCompanyName: arm === "F",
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
  engine: (typeof ENGINES)[number];
  model: string;
  arms: Arm[];
  out?: string;
  only?: string;
  world?: WorldName;
  repeats?: number;
  harnessDir?: string;
  concurrency?: number;
}

const FLAGS = ["--engine", "--model", "--arms", "--out", "--only", "--world", "--repeats", "--harness-dir", "--concurrency"];

const wholeNumber = (flag: string, value: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a whole number, 1 or more`);
  return n;
};

export function parseCycleArgs(argv: string[]): CycleArgs {
  const args: CycleArgs = { engine: "fake", model: "haiku", arms: [...DEFAULT_ARMS] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!FLAGS.includes(flag)) throw new Error(`unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--engine") {
      if (!ENGINES.includes(value as CycleArgs["engine"])) throw new Error("--engine must be fake, claude or claude-session");
      args.engine = value as CycleArgs["engine"];
    } else if (flag === "--model") args.model = value;
    else if (flag === "--out") args.out = value;
    else if (flag === "--only") args.only = value;
    else if (flag === "--harness-dir") args.harnessDir = value;
    else if (flag === "--world") {
      if (!WORLD_NAMES.includes(value as WorldName)) throw new Error("--world must be train or holdout");
      args.world = value as WorldName;
    } else if (flag === "--repeats") args.repeats = wholeNumber(flag, value);
    else if (flag === "--concurrency") args.concurrency = wholeNumber(flag, value);
    else {
      const wanted = value.split(",").map((a) => a.trim().toUpperCase());
      if (!wanted.length || wanted.some((a) => !ARMS.includes(a as Arm))) throw new Error("--arms must be a list of A, B, C, F, N and X");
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
  const live = args.engine !== "fake";
  try {
    const rows = await runCycle({
      engine: args.engine,
      model: live ? args.model : "fake",
      arms: args.arms,
      out,
      chat: args.engine === "claude" ? claudeChat : args.engine === "fake" ? fakeChat : undefined,
      // The session engine holds a process, so every job gets its own and closes it.
      newChat: args.engine === "claude-session" ? () => claudeSession() : undefined,
      // Arms N and X need the real command; with the fake engine they are skipped.
      claudeCode: live ? makeClaudeCodeRun(TURN_LIMIT_MS) : undefined,
      only: args.only,
      world: args.world,
      repeats: args.repeats,
      harnessDir: args.harnessDir,
      concurrency: args.concurrency,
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
