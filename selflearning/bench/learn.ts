#!/usr/bin/env bun
// The self-learning loop: each small harness rewrites its own lessons from its run logs on the train world,
// a judge scores the work, and the learned harnesses are then measured on the holdout world they never saw.
//   bun bench/learn.ts [--engine fake|claude] [--model haiku] [--judge-model sonnet] [--reviser-model sonnet]
//                      [--rounds 2] [--repeats 2] [--holdout-repeats 3] [--types first_touch,follow_up]
//                      [--skip-learning] [--harness-dir <dir>] [--out results/<run-id>]
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeChat } from "../../ox-ts/src/claude-engine";
import type { Config } from "../../ox-ts/src/config";
import type { Harness } from "../../ox-ts/src/harness";
import type { ChatFn } from "../../ox-ts/src/llm";
import { applyLabel } from "../gtm/labels";
import { readWorld, seedData, seedWorld, type WorldName } from "../gtm/world";
import { checkWorld } from "./checks";
import { runStress } from "./classifier-stress";
import { fakeChat } from "./fake-engine";
import { buildItems, type ItemType } from "./items";
import { SMALL, STOCK_HARNESS_DIR, blankRow, loadHarnesses, runOxJob, type RunRow } from "./job";
import { applyVerdict, judge } from "./judge";
import { buildLearnReport } from "./learn-report";
import {
  REVISER_SYSTEM,
  applyChange,
  checkChange,
  describeChange,
  parseChange,
  reviserRequest,
  shortLog,
  worstRuns,
  type Change,
} from "./revise";

const TURN_LIMIT_MS = 5 * 60_000;
/** The judge score must rise by this much, or tokens per solved job fall by this share, for a lesson to be kept. */
export const MIN_JUDGE_GAIN = 0.3;
export const MIN_TOKEN_SAVING = 0.1;

/** A row of learn-runs.jsonl or holdout.jsonl: a job row plus where in the loop it was run. */
export interface LearnRow extends RunRow {
  phase: "learn" | "holdout";
  /** learn: the harness as it stood, or the candidate with the proposed change. holdout: hand-written or learned. */
  variant: "baseline" | "candidate" | "v0" | "learned";
  /** The learning round the row belongs to; 0 on holdout. */
  round: number;
  /** The session log, relative to the run folder. */
  session: string;
}

export interface ScoreSet {
  jobs: number;
  solved: number;
  solvedRate: number;
  /** Jobs the judge gave a score. Reply labels are never judged. */
  judged: number;
  invented: number;
  meanJudge: number | null;
  /** The worker's input and output tokens. Judge tokens are not in here. */
  tokens: number;
  tokensPerSolved: number | null;
  /** Judge calls that failed outright. A set with any is not used to decide. */
  judgeFailures: number;
}

export function scoreSet(rows: RunRow[]): ScoreSet {
  const solved = rows.filter((r) => r.solved).length;
  const scores = rows.flatMap((r) => (r.judgeScore === null ? [] : [r.judgeScore]));
  const tokens = rows.reduce((sum, r) => sum + r.input + r.output, 0);
  return {
    jobs: rows.length,
    solved,
    solvedRate: rows.length ? Math.round((solved / rows.length) * 1000) / 1000 : 0,
    judged: scores.length,
    invented: rows.filter((r) => r.judgeInvented === true).length,
    meanJudge: scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100 : null,
    tokens,
    tokensPerSolved: solved ? Math.round(tokens / solved) : null,
    judgeFailures: rows.filter((r) => r.judgeNote?.startsWith("judge error:")).length,
  };
}

/**
 * Keep a candidate only when it is really better: the solved rate is not lower, no more outputs are
 * judged invented, and either the mean judge score rose by 0.3 or more, or tokens per solved job fell
 * by 10% or more with the mean judge score not lower.
 */
export function decide(before: ScoreSet, after: ScoreSet): { accept: boolean; reason: string } {
  if (after.solvedRate < before.solvedRate) {
    return { accept: false, reason: `solved rate fell from ${before.solvedRate} to ${after.solvedRate}` };
  }
  if (after.invented > before.invented) {
    return { accept: false, reason: `more outputs judged invented: ${after.invented} against ${before.invented}` };
  }
  const judgeGain = before.meanJudge !== null && after.meanJudge !== null ? after.meanJudge - before.meanJudge : null;
  if (judgeGain !== null && judgeGain >= MIN_JUDGE_GAIN - 1e-9) {
    return { accept: true, reason: `mean judge score rose from ${before.meanJudge} to ${after.meanJudge}` };
  }
  const judgeNotLower = before.meanJudge === null ? true : after.meanJudge !== null && after.meanJudge >= before.meanJudge;
  if (before.tokensPerSolved !== null && after.tokensPerSolved !== null && judgeNotLower) {
    const saving = 1 - after.tokensPerSolved / before.tokensPerSolved;
    if (saving >= MIN_TOKEN_SAVING - 1e-9) {
      return {
        accept: true,
        reason: `tokens per solved job fell from ${before.tokensPerSolved} to ${after.tokensPerSolved} with the judge score not lower`,
      };
    }
  }
  return {
    accept: false,
    reason: `no real improvement: mean judge score ${before.meanJudge} to ${after.meanJudge}, tokens per solved job ${before.tokensPerSolved} to ${after.tokensPerSolved}`,
  };
}

/** One line of learning.jsonl: what a round proposed and what became of it. */
export interface LearningEntry {
  type: ItemType;
  round: number;
  fromVersion: number;
  /** The version in use after the round: one higher when the change was accepted. */
  toVersion: number;
  change: Change | null;
  proposal: string;
  before: ScoreSet | null;
  after: ScoreSet | null;
  /** accepted, discarded (tried, not better), rejected (not allowed, never tried) or skipped (a call failed). */
  outcome: "accepted" | "discarded" | "rejected" | "skipped";
  reason: string;
  reviserInput: number;
  reviserOutput: number;
  at: string;
}

export interface LearnOptions {
  engine: string;
  model: string;
  judgeModel: string;
  reviserModel: string;
  rounds: number;
  repeats: number;
  holdoutRepeats: number;
  out: string;
  /** The worker's engine. The judge and the reviser use it too, on their own models, unless given their own. */
  chat: ChatFn;
  judgeChat?: ChatFn;
  reviserChat?: ChatFn;
  /** Which small harnesses learn. Default all four. */
  types?: ItemType[];
  /** Run only the holdout evaluation and the stress test, with the harness files already in `harnessDir`. */
  skipLearning?: boolean;
  /** Where learned harness files are written and read. Default <out>/harnesses. */
  harnessDir?: string;
  runId?: string;
  log?: (line: string) => void;
  turnLimitMs?: number;
}

export interface LearnResult {
  entries: LearningEntry[];
  learnRows: LearnRow[];
  holdoutRows: LearnRow[];
  harnessDir: string;
}

export async function runLearning(opts: LearnOptions): Promise<LearnResult> {
  const out = resolve(opts.out);
  const harnessDir = resolve(opts.harnessDir ?? join(out, "harnesses"));
  const runId = opts.runId ?? new Date().toISOString().replace(/[:.]/g, "-");
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const limitMs = opts.turnLimitMs ?? TURN_LIMIT_MS;
  const types = opts.types ?? SMALL;
  const judgeChat = opts.judgeChat ?? opts.chat;
  const reviserChat = opts.reviserChat ?? opts.chat;
  // Same engine, three models: each role gets its own copy of the settings.
  const cfg: Config = { baseUrl: "", model: opts.model, keySource: "none", mode: "full-access" };
  const judgeCfg: Config = { ...cfg, model: opts.judgeModel };
  const reviserCfg: Config = { ...cfg, model: opts.reviserModel };
  const stock = loadHarnesses().small;
  const trainLeads = seedData("train").leads;

  // The hand-written files are the fixed starting point of every run.
  if (harnessDir === STOCK_HARNESS_DIR) throw new Error("the hand-written harness folder is never written to; pick another --harness-dir");
  mkdirSync(out, { recursive: true });
  mkdirSync(harnessDir, { recursive: true });
  rmSync(join(out, "worlds", "holdout"), { recursive: true, force: true });
  rmSync(join(out, "sessions", "holdout"), { recursive: true, force: true });
  const paths = {
    learnRuns: join(out, "learn-runs.jsonl"),
    learning: join(out, "learning.jsonl"),
    holdout: join(out, "holdout.jsonl"),
  };
  if (!opts.skipLearning) {
    rmSync(join(out, "worlds", "learn"), { recursive: true, force: true });
    rmSync(join(out, "sessions", "learn"), { recursive: true, force: true });
    // A fresh learning run starts from the hand-written harnesses, not from what an earlier run left here.
    for (const file of readdirSync(harnessDir)) {
      if (SMALL.some((type) => file === `${type}.json` || new RegExp(`^${type}[.]v[0-9]+[.]json$`).test(file))) rmSync(join(harnessDir, file));
    }
    writeFileSync(paths.learnRuns, "");
    writeFileSync(paths.learning, "");
  } else {
    // Whatever an earlier run learned stays; a folder that never learned gets empty logs.
    for (const file of [paths.learnRuns, paths.learning]) if (!existsSync(file)) writeFileSync(file, "");
  }
  writeFileSync(paths.holdout, "");
  writeFileSync(
    join(out, "learn-meta.json"),
    JSON.stringify(
      {
        runId,
        engine: opts.engine,
        model: opts.model,
        judgeModel: opts.judgeModel,
        reviserModel: opts.reviserModel,
        rounds: opts.rounds,
        repeats: opts.repeats,
        holdoutRepeats: opts.holdoutRepeats,
        types,
        skippedLearning: Boolean(opts.skipLearning),
        date: new Date().toISOString().slice(0, 10),
      },
      null,
      2,
    ) + "\n",
  );

  /** Run jobs on one fresh world, check each, and have the judge score each draft or report. */
  async function runJobs(o: {
    world: WorldName;
    worldName: string;
    only: ItemType | null;
    harnessFor: (type: ItemType) => Harness;
    phase: LearnRow["phase"];
    variant: LearnRow["variant"];
    round: number;
    repeat: number;
    file: string;
    tag: string;
  }): Promise<LearnRow[]> {
    const worldDir = join(out, "worlds", o.phase, o.worldName);
    seedWorld(worldDir, o.world);
    let items = buildItems(worldDir);
    if (o.only) {
      items = items.filter((i) => i.type === o.only);
      // The report job needs the replies labelled first. In the learning loop that is done here, in code,
      // with the right labels, so the report harness is measured on its own work and not on the labelling.
      if (o.only === "report") for (const reply of readWorld(worldDir).inbox) applyLabel(worldDir, reply.lead, reply.expect);
    }

    const rows: LearnRow[] = [];
    for (const item of items) {
      const harness = o.harnessFor(item.type);
      const session = join("sessions", o.phase, `${o.worldName}-${item.id}.jsonl`);
      const row: LearnRow = {
        ...blankRow({ runId, arm: "B", world: o.world, repeat: o.repeat, model: opts.model, engine: opts.engine }, item, harness),
        phase: o.phase,
        variant: o.variant,
        round: o.round,
        session: session.replaceAll("\\", "/"),
      };
      const output = await runOxJob(row, { item, worldDir, harness, chat: opts.chat, cfg, sessionPath: join(out, session), limitMs });
      if (output !== null) applyVerdict(row, await judge(judgeChat, judgeCfg, worldDir, item, output));
      rows.push(row);
      appendFileSync(o.file, JSON.stringify(row) + "\n");
      log(`[${o.tag}] ${item.id} solved=${row.solved} judge=${row.judgeScore ?? "-"} tokens=${row.input + row.output}${row.solved ? "" : ` (${row.reason})`}`);
    }
    return rows;
  }

  const entries: LearningEntry[] = [];
  const learnRows: LearnRow[] = [];
  const learned: Record<string, Harness> = {};

  const saveHarness = (harness: Harness, withVersionFile: boolean) => {
    const text = JSON.stringify(harness, null, 2) + "\n";
    if (withVersionFile) writeFileSync(join(harnessDir, `${harness.name}.v${harness.version}.json`), text);
    // <type>.json is always the version in use, so the folder works as a --harness-dir.
    writeFileSync(join(harnessDir, `${harness.name}.json`), text);
  };

  if (!opts.skipLearning) {
    for (const type of types) {
      let current = stock[type];
      saveHarness(current, true);
      let beforeRows: LearnRow[] | null = null;

      const runSet = async (harness: Harness, round: number, variant: "baseline" | "candidate") => {
        const rows: LearnRow[] = [];
        for (let repeat = 1; repeat <= opts.repeats; repeat++) {
          rows.push(
            ...(await runJobs({
              world: "train",
              worldName: `${type}-round${round}-${variant}-rep${repeat}`,
              only: type,
              harnessFor: () => harness,
              phase: "learn",
              variant,
              round,
              repeat,
              file: paths.learnRuns,
              tag: `learn ${type} round ${round} ${variant} rep ${repeat}`,
            })),
          );
        }
        learnRows.push(...rows);
        return rows;
      };

      for (let round = 1; round <= opts.rounds; round++) {
        const entry: LearningEntry = {
          type,
          round,
          fromVersion: current.version,
          toVersion: current.version,
          change: null,
          proposal: "",
          before: null,
          after: null,
          outcome: "skipped",
          reason: "",
          reviserInput: 0,
          reviserOutput: 0,
          at: new Date().toISOString(),
        };
        const finish = (outcome: LearningEntry["outcome"], reason: string) => {
          entry.outcome = outcome;
          entry.reason = reason;
          entries.push(entry);
          appendFileSync(paths.learning, JSON.stringify(entry) + "\n");
          log(`[learn ${type} round ${round}] ${outcome}: ${reason}${entry.proposal ? ` | ${entry.proposal}` : ""}`);
        };

        // 1. How the harness does as it stands. An accepted candidate's runs are reused as the next baseline.
        if (!beforeRows) beforeRows = await runSet(current, round, "baseline");
        const before = scoreSet(beforeRows);
        entry.before = before;
        if (before.judgeFailures) {
          beforeRows = null;
          finish("skipped", `${before.judgeFailures} judge call(s) failed in the baseline runs`);
          continue;
        }

        // 2 to 4. The worst runs, cut short, go to the reviser, which proposes one change.
        let reply: Awaited<ReturnType<ChatFn>>;
        try {
          const logs = worstRuns(beforeRows).map((row) => shortLog(row, join(out, row.session)));
          reply = await reviserChat(
            reviserCfg,
            [
              { role: "system", content: REVISER_SYSTEM },
              { role: "user", content: reviserRequest(current, logs) },
            ],
            [],
          );
        } catch (err) {
          finish("skipped", `reviser error: ${(err as Error).message}`);
          continue;
        }
        entry.reviserInput = reply.usage.input;
        entry.reviserOutput = reply.usage.output;
        const change = parseChange(reply.text);
        if (!change) {
          entry.proposal = reply.text.slice(0, 200);
          finish("rejected", "the reviser's reply was not one of the three allowed changes");
          continue;
        }
        entry.change = change;
        entry.proposal = describeChange(change);
        const refusal = checkChange(current, change, trainLeads);
        if (refusal) {
          finish("rejected", refusal);
          continue;
        }

        // 5 and 6. Try the candidate on the same jobs and keep it only when it is really better.
        const candidate = applyChange(current, change);
        const afterRows = await runSet(candidate, round, "candidate");
        const after = scoreSet(afterRows);
        entry.after = after;
        if (after.judgeFailures) {
          finish("skipped", `${after.judgeFailures} judge call(s) failed in the candidate runs`);
          continue;
        }
        const verdict = decide(before, after);
        if (verdict.accept) {
          current = candidate;
          beforeRows = afterRows;
          entry.toVersion = candidate.version;
          saveHarness(candidate, true);
          finish("accepted", verdict.reason);
        } else {
          finish("discarded", verdict.reason);
        }
      }
      learned[type] = current;
    }
  }

  // Holdout: the hand-written harnesses against the learned ones, on leads the loop never saw, job type given.
  const learnedSet = loadHarnesses(harnessDir).small;
  for (const type of SMALL) if (learned[type]) learnedSet[type] = learned[type];
  const holdoutRows: LearnRow[] = [];
  const problems: Record<string, string[]> = {};
  for (const variant of ["v0", "learned"] as const) {
    const set = variant === "v0" ? stock : learnedSet;
    for (let repeat = 1; repeat <= opts.holdoutRepeats; repeat++) {
      const worldName = `${variant}-rep${repeat}`;
      holdoutRows.push(
        ...(await runJobs({
          world: "holdout",
          worldName,
          only: null,
          harnessFor: (type) => set[type],
          phase: "holdout",
          variant,
          round: 0,
          repeat,
          file: paths.holdout,
          tag: `holdout ${variant} rep ${repeat}`,
        })),
      );
      problems[worldName] = checkWorld(join(out, "worlds", "holdout", worldName), "holdout");
      if (problems[worldName].length) log(`[holdout ${variant} rep ${repeat}] guardrail problems: ${problems[worldName].join("; ")}`);
    }
  }
  writeFileSync(join(out, "holdout-problems.json"), JSON.stringify(problems, null, 2) + "\n");

  // The classifier is not learned; it is stressed with the hand-written descriptions.
  await runStress(opts.chat, cfg, Object.values(stock), out, log);

  buildLearnReport(out);
  return { entries, learnRows, holdoutRows, harnessDir };
}

export interface LearnArgs {
  engine: "fake" | "claude";
  model: string;
  judgeModel: string;
  reviserModel: string;
  rounds: number;
  repeats: number;
  holdoutRepeats: number;
  types?: ItemType[];
  skipLearning: boolean;
  harnessDir?: string;
  out?: string;
}

const VALUE_FLAGS = ["--engine", "--model", "--judge-model", "--reviser-model", "--rounds", "--repeats", "--holdout-repeats", "--types", "--harness-dir", "--out"];

export function parseLearnArgs(argv: string[]): LearnArgs {
  const args: LearnArgs = { engine: "fake", model: "haiku", judgeModel: "sonnet", reviserModel: "sonnet", rounds: 2, repeats: 2, holdoutRepeats: 3, skipLearning: false };
  const count = (flag: string, value: string, min: number) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) throw new Error(`${flag} must be a whole number, ${min} or more`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--skip-learning") {
      args.skipLearning = true;
      continue;
    }
    if (!VALUE_FLAGS.includes(flag)) throw new Error(`unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--engine") {
      if (value !== "fake" && value !== "claude") throw new Error("--engine must be fake or claude");
      args.engine = value;
    } else if (flag === "--model") args.model = value;
    else if (flag === "--judge-model") args.judgeModel = value;
    else if (flag === "--reviser-model") args.reviserModel = value;
    else if (flag === "--rounds") args.rounds = count(flag, value, 0);
    else if (flag === "--repeats") args.repeats = count(flag, value, 1);
    else if (flag === "--holdout-repeats") args.holdoutRepeats = count(flag, value, 1);
    else if (flag === "--harness-dir") args.harnessDir = value;
    else if (flag === "--out") args.out = value;
    else {
      const wanted = value.split(",").map((t) => t.trim());
      if (!wanted.length || wanted.some((t) => !SMALL.includes(t as ItemType))) throw new Error(`--types must be a list of ${SMALL.join(", ")}`);
      args.types = SMALL.filter((t) => wanted.includes(t));
    }
  }
  return args;
}

if (import.meta.main) {
  let args: LearnArgs;
  try {
    args = parseLearnArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`learn: ${(err as Error).message}\n`);
    process.exit(2);
  }
  const runId = `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-learn-${args.engine}`;
  const out = resolve(args.out ?? join(import.meta.dir, "..", "results", runId));
  const fake = args.engine === "fake";
  try {
    const result = await runLearning({
      engine: args.engine,
      model: fake ? "fake" : args.model,
      judgeModel: fake ? "fake" : args.judgeModel,
      reviserModel: fake ? "fake" : args.reviserModel,
      rounds: args.rounds,
      repeats: args.repeats,
      holdoutRepeats: args.holdoutRepeats,
      types: args.types,
      skipLearning: args.skipLearning,
      harnessDir: args.harnessDir,
      out,
      chat: fake ? fakeChat : claudeChat,
      runId,
    });
    const kept = result.entries.filter((e) => e.outcome === "accepted").length;
    process.stderr.write(`${result.entries.length} learning round(s), ${kept} accepted; ${result.holdoutRows.length} holdout rows\n`);
    console.log(join(out, "learning-report.html"));
    process.exit(0);
  } catch (err) {
    process.stderr.write(`learn: ${(err as Error).message}\n`);
    process.exit(1);
  }
}
