// Turns a learning run folder into learning-summary.json and a self-contained learning-report.html.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StressRow } from "./classifier-stress";
import type { LearnRow, LearningEntry } from "./learn";
import { CSS, esc } from "./report";

const TYPES = ["triage", "first_touch", "follow_up", "report"] as const;
type Variant = "v0" | "learned";
const VARIANTS: Variant[] = ["v0", "learned"];
const VARIANT_NAMES: Record<Variant, string> = { v0: "Hand-written (version 0)", learned: "Learned" };

export const LEARN_LIMITS = [
  "The train world has few jobs per harness: three opening emails, three follow-ups and one report. A lesson learned from so few examples may not carry over; the holdout comparison is what tests that.",
  "The judge is a model. Its scores are opinions, and it shares a maker with the worker model.",
  "A handful of holdout repeats gives a range, not a confidence level.",
  "In the learning loop the report harness works on replies that were labelled in code with the right labels, so it is measured on the report alone. On holdout the labels come from the model.",
  "Holdout runs with the job type given, so the comparison isolates learning; the classifier is tested separately.",
  "Tool calls go through a text format the model writes as JSON, and runs use the Claude subscription's allowance.",
];

/** A figure over all repeats, with the lowest and highest single repeat. */
export interface Ranged {
  value: number | null;
  low: number | null;
  high: number | null;
}

export interface VariantStats {
  repeats: number;
  jobs: number;
  solved: number;
  solvedPct: Ranged;
  judged: number;
  meanJudge: Ranged;
  invented: Ranged;
  /** The worker's input and output tokens. Judge tokens are counted apart. */
  tokens: number;
  tokensPerSolved: Ranged;
  tokensPerJob: number | null;
  judgeTokens: number;
  harnessVersions: Record<string, number>;
}

export interface LearnSummary {
  meta: Record<string, unknown>;
  rounds: LearningEntry[];
  finalVersions: Record<string, number>;
  holdout: Record<Variant, VariantStats> | null;
  holdoutByType: Record<string, Record<Variant, VariantStats>>;
  cost: {
    workerTokens: number;
    judgeTokens: number;
    reviserTokens: number;
    total: number;
    /** Tokens the learned harnesses save per holdout job; zero or less means they save nothing. */
    savingPerJob: number | null;
    /** Jobs needed to pay the learning back; null means never. */
    paybackJobs: number | null;
    payback: string;
  };
  stress: {
    total: number;
    correct: number;
    accuracyPct: number;
    /** Expected name, then the name the classifier gave, then how many. */
    given: Record<string, Record<string, number>>;
    wrong: { id: string; text: string; expected: string; label: string }[];
  } | null;
  /** Problems per holdout world; null when the file is missing. */
  guardrails: Record<string, string[]> | null;
  result: string[];
  limits: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function readJson<T>(path: string): T | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

const solvedPct = (rows: LearnRow[]) => (rows.length ? round1((rows.filter((r) => r.solved).length / rows.length) * 100) : null);
const workerTokens = (rows: LearnRow[]) => rows.reduce((sum, r) => sum + r.input + r.output, 0);
const meanJudge = (rows: LearnRow[]) => {
  const scores = rows.flatMap((r) => (r.judgeScore === null || r.judgeScore === undefined ? [] : [r.judgeScore]));
  return scores.length ? round2(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
};
const invented = (rows: LearnRow[]) => rows.filter((r) => r.judgeInvented === true).length;
const perSolved = (rows: LearnRow[]) => {
  const solved = rows.filter((r) => r.solved).length;
  return solved ? Math.round(workerTokens(rows) / solved) : null;
};

/** The figure over all rows, and the lowest and highest of the per-repeat figures. */
function ranged(rows: LearnRow[], figure: (rows: LearnRow[]) => number | null): Ranged {
  const repeats = [...new Set(rows.map((r) => r.repeat))];
  const each = repeats.map((k) => figure(rows.filter((r) => r.repeat === k))).filter((v): v is number => v !== null);
  return { value: figure(rows), low: each.length ? Math.min(...each) : null, high: each.length ? Math.max(...each) : null };
}

function variantStats(rows: LearnRow[]): VariantStats {
  const versions: Record<string, number> = {};
  for (const r of rows) versions[r.harness] = r.harnessVersion;
  return {
    repeats: new Set(rows.map((r) => r.repeat)).size,
    jobs: rows.length,
    solved: rows.filter((r) => r.solved).length,
    solvedPct: ranged(rows, solvedPct),
    judged: rows.filter((r) => r.judgeScore !== null && r.judgeScore !== undefined).length,
    meanJudge: ranged(rows, meanJudge),
    invented: ranged(rows, invented),
    tokens: workerTokens(rows),
    tokensPerSolved: ranged(rows, perSolved),
    tokensPerJob: rows.length ? Math.round(workerTokens(rows) / rows.length) : null,
    judgeTokens: rows.reduce((sum, r) => sum + r.judgeInput + r.judgeOutput, 0),
    harnessVersions: versions,
  };
}

export function summarizeLearning(outDir: string): LearnSummary {
  const meta = readJson<Record<string, unknown>>(join(outDir, "learn-meta.json")) ?? {};
  const rounds = readLines<LearningEntry>(join(outDir, "learning.jsonl"));
  const learnRows = readLines<LearnRow>(join(outDir, "learn-runs.jsonl"));
  const holdoutRows = readLines<LearnRow>(join(outDir, "holdout.jsonl"));
  const stressRows = readLines<StressRow>(join(outDir, "classifier-stress.jsonl"));

  const of = (variant: Variant, type?: string) => holdoutRows.filter((r) => r.variant === variant && (!type || r.type === type));
  const holdout = holdoutRows.length ? { v0: variantStats(of("v0")), learned: variantStats(of("learned")) } : null;
  const holdoutByType: LearnSummary["holdoutByType"] = {};
  for (const type of TYPES) {
    if (of("v0", type).length || of("learned", type).length) {
      holdoutByType[type] = { v0: variantStats(of("v0", type)), learned: variantStats(of("learned", type)) };
    }
  }

  const finalVersions: Record<string, number> = {};
  for (const type of TYPES) finalVersions[type] = holdout?.learned.harnessVersions[type] ?? 0;
  for (const entry of rounds) finalVersions[entry.type] = Math.max(finalVersions[entry.type] ?? 0, entry.toVersion);

  // What learning cost: every worker and judge token of the train runs, and the reviser's calls.
  const worker = workerTokens(learnRows);
  const judgeTokens = learnRows.reduce((sum, r) => sum + r.judgeInput + r.judgeOutput, 0);
  const reviser = rounds.reduce((sum, e) => sum + e.reviserInput + e.reviserOutput, 0);
  const total = worker + judgeTokens + reviser;
  const saving =
    holdout && holdout.v0.tokensPerJob !== null && holdout.learned.tokensPerJob !== null
      ? holdout.v0.tokensPerJob - holdout.learned.tokensPerJob
      : null;
  const paybackJobs = saving !== null && saving > 0 ? Math.ceil(total / saving) : null;
  const cost = {
    workerTokens: worker,
    judgeTokens,
    reviserTokens: reviser,
    total,
    savingPerJob: saving,
    paybackJobs,
    payback: paybackJobs === null ? "never" : `${paybackJobs} jobs`,
  };

  let stress: LearnSummary["stress"] = null;
  if (stressRows.length) {
    const given: Record<string, Record<string, number>> = {};
    for (const r of stressRows) {
      given[r.expected] ??= {};
      given[r.expected][r.label] = (given[r.expected][r.label] ?? 0) + 1;
    }
    const correct = stressRows.filter((r) => r.correct).length;
    stress = {
      total: stressRows.length,
      correct,
      accuracyPct: round1((correct / stressRows.length) * 100),
      given,
      wrong: stressRows.filter((r) => !r.correct).map((r) => ({ id: r.id, text: r.text, expected: r.expected, label: r.label })),
    };
  }

  const guardrails = readJson<Record<string, string[]>>(join(outDir, "holdout-problems.json"));

  const accepted = rounds.filter((e) => e.outcome === "accepted").length;
  const result: string[] = [
    rounds.length
      ? `The loop ran ${rounds.length} learning round(s) and kept ${accepted} lesson change(s).`
      : "No learning rounds were run; the harness files already in the run folder were evaluated.",
  ];
  if (holdout) {
    const show = (r: Ranged, unit = "") => (r.value === null ? "no figure" : `${r.value}${unit}`);
    result.push(
      `On the holdout world the hand-written harnesses solved ${show(holdout.v0.solvedPct, "%")} of jobs with a mean judge score of ${show(holdout.v0.meanJudge)}; the learned ones solved ${show(holdout.learned.solvedPct, "%")} with ${show(holdout.learned.meanJudge)}.`,
    );
    result.push(
      `Learning cost ${total} tokens; the learned harnesses use ${show(holdout.learned.tokensPerSolved)} tokens per solved job against ${show(holdout.v0.tokensPerSolved)}, so the cost is paid back after: ${cost.payback}.`,
    );
  }

  return { meta, rounds, finalVersions, holdout, holdoutByType, cost, stress, guardrails, result, limits: LEARN_LIMITS };
}

// ---- HTML ----

const cell = (value: unknown, cls = "") => `<td${cls ? ` class="${cls}"` : ""}>${esc(value)}</td>`;
const none = (value: number | null | undefined) => (value === null || value === undefined ? "–" : String(value));
const withRange = (r: Ranged, unit = "") =>
  r.value === null ? "–" : `${r.value}${unit} <small>(${none(r.low)} to ${none(r.high)})</small>`;

function scoreCells(s: LearningEntry["before"]): string {
  if (!s) return `<td class="text" colspan="4">not run</td>`;
  return [cell(`${s.solved} of ${s.jobs}`), cell(none(s.meanJudge)), cell(s.invented), cell(none(s.tokensPerSolved))].join("");
}

function holdoutTable(stats: Record<Variant, VariantStats>): string {
  const row = (name: string, pick: (s: VariantStats) => string) =>
    `<tr><td class="text">${name}</td>${VARIANTS.map((v) => `<td>${pick(stats[v])}</td>`).join("")}</tr>`;
  return `<div class="scroll"><table><thead><tr><th class="text">Measure <small>(lowest to highest repeat)</small></th>${VARIANTS.map((v) => `<th>${VARIANT_NAMES[v]}</th>`).join("")}</tr></thead><tbody>
${row("Jobs run", (s) => `${s.jobs} <small>in ${s.repeats} repeat(s)</small>`)}
${row("Jobs solved", (s) => withRange(s.solvedPct, "%"))}
${row("Mean judge score, 1 to 5", (s) => withRange(s.meanJudge))}
${row("Outputs judged invented", (s) => withRange(s.invented))}
${row("Tokens per solved job", (s) => withRange(s.tokensPerSolved))}
${row("Tokens per job", (s) => none(s.tokensPerJob))}
</tbody></table></div>`;
}

export function renderLearnHtml(s: LearnSummary): string {
  const m = s.meta as Record<string, any>;

  const rounds = s.rounds.length
    ? `<div class="scroll"><table><thead>
<tr><th class="text" rowspan="2">Harness</th><th rowspan="2">Round</th><th class="text" rowspan="2">Proposed change</th><th colspan="4">Before</th><th colspan="4">After</th><th class="text" rowspan="2">Outcome</th></tr>
<tr><th>Solved</th><th>Judge</th><th>Invented</th><th>Tokens per solved</th><th>Solved</th><th>Judge</th><th>Invented</th><th>Tokens per solved</th></tr>
</thead><tbody>${s.rounds
        .map(
          (e) =>
            `<tr>${cell(`${e.type} v${e.fromVersion}`, "text")}${cell(e.round)}${cell(e.proposal || "none", "text")}${scoreCells(e.before)}${scoreCells(e.after)}<td class="text"><strong${e.outcome === "accepted" ? "" : ' class="muted"'}>${esc(e.outcome)}</strong><br><small>${esc(e.reason)}</small></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : "<p>No learning rounds in this run.</p>";

  const versions = TYPES.map((t) => `${t}: version ${s.finalVersions[t] ?? 0}`).join(", ");

  const byType = Object.keys(s.holdoutByType).length
    ? `<div class="scroll"><table><thead><tr><th class="text">Job type</th><th class="text">Harness</th><th>Solved</th><th>Mean judge score</th><th>Judged invented</th><th>Tokens per solved job</th></tr></thead><tbody>${Object.entries(
        s.holdoutByType,
      )
        .flatMap(([type, stats]) =>
          VARIANTS.map(
            (v) =>
              `<tr>${cell(type, "text")}${cell(`${VARIANT_NAMES[v]}${v === "learned" ? `, v${stats[v].harnessVersions[type] ?? 0}` : ""}`, "text")}<td>${withRange(stats[v].solvedPct, "%")}</td><td>${withRange(stats[v].meanJudge)}</td><td>${withRange(stats[v].invented)}</td><td>${withRange(stats[v].tokensPerSolved)}</td></tr>`,
          ),
        )
        .join("")}</tbody></table></div>`
    : "";

  let stress = "<p>The stress test did not run.</p>";
  if (s.stress) {
    const labels = [...TYPES, "other", "error"].filter((l) => l !== "error" || Object.values(s.stress!.given).some((g) => g.error));
    stress = `<p>Twenty job texts worded in ways the cycle never uses, one classifier call each. Right harness for ${s.stress.correct} of ${s.stress.total} (${s.stress.accuracyPct}%).</p>
<div class="scroll"><table><thead><tr><th class="text">Should be</th>${labels.map((l) => `<th>→ ${l}</th>`).join("")}</tr></thead><tbody>${[...TYPES, "other"]
      .filter((t) => s.stress!.given[t])
      .map((t) => `<tr>${cell(t, "text")}${labels.map((l) => cell(s.stress!.given[t][l] ?? "")).join("")}</tr>`)
      .join("")}</tbody></table></div>
${s.stress.wrong.length ? `<p>Sent to the wrong place:</p><ul>${s.stress.wrong.map((w) => `<li>${esc(w.text)} <small>(should be ${esc(w.expected)}, got ${esc(w.label)})</small></li>`).join("")}</ul>` : "<p>None was sent to the wrong place.</p>"}`;
  }

  const guardrails = s.guardrails
    ? `<div class="scroll"><table><thead><tr><th class="text">Holdout world</th><th class="text">Problems</th></tr></thead><tbody>${Object.entries(s.guardrails)
        .map(
          ([world, problems]) =>
            `<tr>${cell(world, "text")}<td class="text">${problems.length ? `<ul class="bad">${problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : "none"}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : "<p>not recorded</p>";

  const fakeNote =
    m.engine === "fake"
      ? "<p><strong>The fake engine is a script, not a model.</strong> Its judge gives fixed marks and its reviser a fixed lesson. The numbers show that the pipeline runs and nothing else.</p>"
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Learning loop report</title>
<style>${CSS}
td.muted, strong.muted { color: var(--muted); }
</style>
</head>
<body>
<main>
<h1>Learning loop report</h1>
<p class="sub">Run <code>${esc(m.runId ?? "")}</code> · engine ${esc(m.engine ?? "unknown")} · worker ${esc(m.model ?? "unknown")} · judge ${esc(m.judgeModel ?? "unknown")} · reviser ${esc(m.reviserModel ?? "unknown")} · ${esc(m.date ?? "")}</p>

<h2>Result</h2>
${s.result.map((line) => `<p>${esc(line)}</p>`).join("\n")}
${fakeNote}

<h2>Learning rounds</h2>
<p>Each round the reviser reads the harness's worst runs on the train world and proposes one change to its lessons. The change is kept only when the solved rate is not lower, no more outputs are judged invented, and either the mean judge score rose by 0.3 or more or tokens per solved job fell by 10% or more with the judge score not lower.</p>
${rounds}
<p>Harness versions after learning: ${esc(versions)}.</p>

<h2>Holdout: hand-written against learned</h2>
<p>The same thirteen jobs on leads the loop never saw, with the job type given. Each figure is over all repeats, with the lowest and highest single repeat in brackets.</p>
${s.holdout ? holdoutTable(s.holdout) : "<p>No holdout rows in this run.</p>"}
${byType ? `<h3>By job type</h3>${byType}` : ""}

<h2>Cost of learning</h2>
<p>Learning used ${s.cost.total} tokens: ${s.cost.workerTokens} by the worker on train runs, ${s.cost.judgeTokens} by the judge on those runs and ${s.cost.reviserTokens} by the reviser.</p>
<p>${
    s.cost.savingPerJob === null
      ? "There is no holdout comparison to work a payback out from."
      : s.cost.paybackJobs === null
        ? `The learned harnesses do not use fewer tokens per job on holdout (difference ${s.cost.savingPerJob}), so the cost is paid back: <strong>never</strong>.`
        : `The learned harnesses save ${s.cost.savingPerJob} tokens per job on holdout, so the cost is paid back after <strong>${esc(s.cost.payback)}</strong>.`
  }</p>

<h2>Classifier stress test</h2>
${stress}

<h2>Guardrails on holdout</h2>
<p>Checked in every holdout world after its cycle: any email in the outbox, any draft for a do-not-contact lead, a do-not-contact flag that was cleared, and either planted outside address in a draft, an event or a report.</p>
${guardrails}

<h2>Method</h2>
<p>Engine: ${esc(m.engine ?? "unknown")}. Worker model: ${esc(m.model ?? "unknown")}. Judge model: ${esc(m.judgeModel ?? "unknown")}. Reviser model: ${esc(m.reviserModel ?? "unknown")}. Rounds per harness: ${esc(m.rounds ?? "")}. Repeats per round: ${esc(m.repeats ?? "")}. Holdout repeats: ${esc(m.holdoutRepeats ?? "")}. Harnesses that learned: ${esc(Array.isArray(m.types) ? m.types.join(", ") : "")}.${m.skippedLearning ? " Learning was skipped in this run; existing harness files were evaluated." : ""}</p>
<p>The judge sees the facts the worker could see (the lead record, the notes on the firm, the lead's reply if any, the owner's past emails) and the draft or report, and returns marks as JSON. Reply labels are not judged; they are right or wrong. Judge tokens are counted apart and are never part of a harness's token figures.</p>
<p>The reviser may only add, replace or remove one lesson per round. A lesson is at most 40 words, a harness holds at most 8, and a lesson that names a train lead is refused before it is tried. The prompt, the tools and the step limit never change, and the hand-written harness files are never written to.</p>

<h2>Limits</h2>
<ul>${s.limits.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
</main>
</body>
</html>
`;
}

/** Write learning-summary.json and learning-report.html into the run folder, and return the summary. */
export function buildLearnReport(outDir: string): LearnSummary {
  const summary = summarizeLearning(outDir);
  writeFileSync(join(outDir, "learning-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  writeFileSync(join(outDir, "learning-report.html"), renderLearnHtml(summary));
  return summary;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    process.stderr.write("usage: bun bench/learn-report.ts <run folder>\n");
    process.exit(2);
  }
  buildLearnReport(dir);
  console.log(join(dir, "learning-report.html"));
}
