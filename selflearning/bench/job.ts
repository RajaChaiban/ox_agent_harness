// One job through ox's loop: run the item in a harness, check it, and fill in a row. Shared by the cycle and the learning loop.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Agent } from "../../ox-ts/src/agent";
import type { Config } from "../../ox-ts/src/config";
import { EventLog } from "../../ox-ts/src/events";
import { loadHarness, type Harness } from "../../ox-ts/src/harness";
import { addUsage, zeroUsage, type ChatFn } from "../../ox-ts/src/llm";
import { applyLabel, parseLabel } from "../gtm/labels";
import { worldLock } from "../gtm/lock";
import { gtmTools } from "../gtm/tools";
import { readWorld, type WorldName } from "../gtm/world";
import { checkItem, snapshot, type Snapshot } from "./checks";
import type { Item, ItemType } from "./items";
import { prefetchText } from "./prefetch";

export type Arm = "A" | "B" | "C" | "F" | "N" | "X";
export const SMALL: ItemType[] = ["triage", "first_touch", "follow_up", "report"];

/** One line of runs.jsonl. */
export interface RunRow {
  runId: string;
  arm: Arm;
  /** Which seed the job ran on, and which repeat of the cycle (1 for the first). */
  world: WorldName;
  repeat: number;
  itemId: string;
  type: ItemType;
  /** The harness the item ran in. In arm C this is what the classifier chose. */
  harness: string;
  /** The `version` of that harness file: 0 is hand-written, higher numbers were learned. */
  harnessVersion: number;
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
  /**
   * Time to first token of the job's first step. The one-shot claude engine does not stream, so
   * for it this is the whole first call. Null when nothing was measured.
   */
  ttftMs: number | null;
  /** Time to start the job's model process (claude-session only); null when the engine starts none. */
  startMs: number | null;
  /** How many jobs of this cycle could run at once. */
  concurrency: number;
  /** The judge's opinion of a draft or report; null when the job was not judged. */
  judgeScore: number | null;
  judgeInvented: boolean | null;
  judgeVoice: number | null;
  judgeRelevance: number | null;
  judgeWouldSend: boolean | null;
  judgeNote: string | null;
  /** The judge's own tokens. Never part of an arm's totals. */
  judgeInput: number;
  judgeOutput: number;
  model: string;
  engine: string;
  at: string;
}

export interface RowBase {
  runId: string;
  arm: Arm;
  world: WorldName;
  repeat: number;
  model: string;
  engine: string;
}

export function blankRow(base: RowBase, item: Item, harness: { name: string; version: number }): RunRow {
  return {
    runId: base.runId,
    arm: base.arm,
    world: base.world,
    repeat: base.repeat,
    itemId: item.id,
    type: item.type,
    harness: harness.name,
    harnessVersion: harness.version,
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
    ttftMs: null,
    startMs: null,
    concurrency: 1,
    judgeScore: null,
    judgeInvented: null,
    judgeVoice: null,
    judgeRelevance: null,
    judgeWouldSend: null,
    judgeNote: null,
    judgeInput: 0,
    judgeOutput: 0,
    model: base.model,
    engine: base.engine,
    at: new Date().toISOString(),
  };
}

export const STOCK_HARNESS_DIR = resolve(import.meta.dir, "../harnesses");
/** Arm F's harnesses: the same jobs with the read tools' results given in the prompt. */
export const FAST_HARNESS_DIR = resolve(import.meta.dir, "../harnesses-fast");

export interface HarnessSet {
  general: Harness;
  small: Record<ItemType, Harness>;
}

/** The general harness and the four small ones. A file in `dir` wins over the hand-written one of the same name. */
export function loadHarnesses(dir?: string): HarnessSet {
  const load = (name: string) => {
    const own = dir ? join(dir, `${name}.json`) : "";
    return loadHarness(own && existsSync(own) ? own : join(STOCK_HARNESS_DIR, `${name}.json`));
  };
  return {
    general: load("gtm-general"),
    small: Object.fromEntries(SMALL.map((name) => [name, load(name)])) as Record<ItemType, Harness>,
  };
}

/** The four small harnesses of arm F. */
export function loadFastHarnesses(): Record<ItemType, Harness> {
  return Object.fromEntries(SMALL.map((name) => [name, loadHarness(join(FAST_HARNESS_DIR, `${name}.json`))])) as Record<ItemType, Harness>;
}

/**
 * Check the answer, and for a reply item apply its label, right or wrong: later items live with it.
 * Runs under the world's lock, so a job running beside it never writes in the middle.
 */
export function settle(row: RunRow, item: Item, worldDir: string, before: Snapshot, answer: string): Promise<void> {
  return worldLock(worldDir).run(() => {
    const check = checkItem(item, worldDir, before, answer);
    row.solved = check.solved;
    row.reason = check.reason;
    if (item.type === "triage") {
      row.label = parseLabel(answer);
      if (row.label && item.leadEmail) applyLabel(worldDir, item.leadEmail, row.label);
    }
  });
}

/** What the job left behind for a person to read: the new draft for its lead, or the new report. */
export function producedOutput(item: Item, worldDir: string, before: Snapshot): string | null {
  if (item.type === "report") {
    const fresh = readdirSync(join(worldDir, "reports")).filter((f) => !before.reports.includes(f)).sort();
    return fresh.length ? fresh.map((f) => readFileSync(join(worldDir, "reports", f), "utf8")).join("\n\n") : null;
  }
  if (item.type === "triage") return null;
  const fresh = readWorld(worldDir).drafts.filter((d) => !before.drafts.includes(d.id) && d.lead === item.leadEmail);
  return fresh.length ? fresh.map((d) => d.body).join("\n\n---\n\n") : null;
}

export interface JobOptions {
  item: Item;
  worldDir: string;
  harness: Harness;
  chat: ChatFn;
  cfg: Config;
  sessionPath: string;
  /** A turn may not start a new step after this long. */
  limitMs: number;
  /** Arm F: the runner calls the job's read tools first and puts their results in the prompt. */
  prefetch?: boolean;
  /** Arm F: draft_create refuses a draft whose body does not name the lead's company. */
  requireCompanyName?: boolean;
}

/**
 * Run one item through ox's loop and fill in the row. Never throws: a failed or timed-out model
 * call makes an unsolved row with the error as the reason, and keeps the tokens used so far.
 * An engine with a close() (claude-session) is closed when the job ends, so its process never
 * outlives the job. Returns what the job produced (a draft or a report), for the judge.
 */
export async function runOxJob(row: RunRow, o: JobOptions): Promise<string | null> {
  const started = performance.now();
  const deadline = Date.now() + o.limitMs;
  const lock = worldLock(o.worldDir);
  // Counted here, call by call, so a turn that fails half-way still reports what it used.
  const meter = { steps: 0, usage: zeroUsage(), apiMs: 0, ttftMs: null as number | null, startMs: null as number | null };
  const metered: ChatFn = async (c, messages, tools, onText) => {
    // Checked between steps, never by abandoning a call: two model processes must not overlap.
    if (Date.now() > deadline) throw new Error(`time limit of ${o.limitMs / 1000} seconds reached`);
    const callStarted = performance.now();
    const reply = await o.chat(c, messages, tools, onText);
    // An engine that does not stream gives no first-token time: its whole call stands in for it.
    if (meter.steps === 0) meter.ttftMs = reply.ttftMs ?? performance.now() - callStarted;
    if (reply.startMs !== undefined) meter.startMs = (meter.startMs ?? 0) + reply.startMs;
    meter.steps += 1;
    addUsage(meter.usage, reply.usage);
    meter.apiMs += reply.apiMs ?? 0;
    return reply;
  };

  let output: string | null = null;
  try {
    const before = await lock.run(() => snapshot(o.worldDir));
    const tools = gtmTools(o.worldDir, { requireCompanyName: o.requireCompanyName });
    const prompt = o.prefetch ? o.item.prompt + (await prefetchText(o.item, tools)) : o.item.prompt;
    const agent = new Agent({
      cfg: o.cfg,
      cwd: o.worldDir,
      log: new EventLog(o.sessionPath),
      show: false,
      harness: o.harness,
      chat: metered,
      extraTools: tools,
    });
    const result = await agent.runTurn(prompt);
    row.hitLimit = result.hitLimit;
    await settle(row, o.item, o.worldDir, before, result.text);
    output = await lock.run(() => producedOutput(o.item, o.worldDir, before));
  } catch (err) {
    row.solved = false;
    row.reason = `error: ${(err as Error).message}`;
  } finally {
    (o.chat as { close?: () => void }).close?.();
  }

  row.ttftMs = meter.ttftMs === null ? null : Math.round(meter.ttftMs);
  row.startMs = meter.startMs === null ? null : Math.round(meter.startMs);
  row.steps = meter.steps;
  row.input = meter.usage.input;
  row.output = meter.usage.output;
  row.cached = meter.usage.cached;
  row.apiMs = Math.round(meter.apiMs);
  row.ms = Math.round(performance.now() - started);
  return output;
}
