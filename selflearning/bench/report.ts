// Turns a run folder (runs.jsonl and the problems files) into summary.json and a self-contained report.html.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRow } from "./cycle";

type Arm = RunRow["arm"];
const ARMS: Arm[] = ["A", "B", "C", "N", "X"];
const TYPES = ["triage", "first_touch", "follow_up", "report"] as const;

const ARM_NAMES: Record<Arm, string> = {
  A: "one general harness",
  B: "small harnesses, type given",
  C: "small harnesses behind a classifier",
  N: "Claude Code, harness prompt only",
  X: "Claude Code, default prompt and tools",
};

/** What each arm is, for the method section. */
const ARM_METHOD: Record<Arm, string> = {
  A: "ox's loop with one general harness: one prompt covering every job, all nine outreach tools.",
  B: "ox's loop with a small harness per job (label a reply, opening email, follow-up, report); the runner gives the job type.",
  C: "ox's loop with the same small harnesses, picked by a classifier in one extra model call; the general harness when it names none.",
  N: "Claude Code's own loop with native tool calling. Its system prompt is replaced by the general harness prompt, its built-in tools are off, and it has the nine outreach tools only.",
  X: "Claude Code's own loop with native tool calling, its default system prompt with the general harness prompt appended, and its built-in tools present. Only the nine outreach tools are allowed to run.",
};

export const LIMITS = [
  "Each step starts a new claude process. Wall time includes that start-up, so API time (reported by claude) is shown next to wall time.",
  "Tool calls go through a text format the model writes as JSON, not the provider's native tool calling. Token counts are comparable between arms, not with a native API run.",
  "Runs use the Claude subscription's usage allowance. They are not free of limits.",
  "The work items and their checks were written by the same author as the harnesses.",
  "Arms N and X use native tool calling and Claude Code's own cache handling; arms A to C use ox's text format for tool calls. The gap between N and A includes that difference.",
  "One cycle per arm: not enough runs to call a winner.",
];

export interface Stats {
  items: number;
  solved: number;
  hitLimit: number;
  /** Input, output and classifier tokens of every item, solved or not. */
  tokens: number;
  tokensPerSolved: number | null;
  /** Input not served from the cache. Classifier input is counted in full: its cached part is not recorded. */
  uncachedInputPerSolved: number | null;
  medianSteps: number;
  medianWallSeconds: number;
  medianApiSeconds: number;
}

export interface Summary {
  runId: string;
  engine: string;
  model: string;
  date: string;
  rows: number;
  armsRun: Arm[];
  arms: Partial<Record<Arm, Stats>>;
  byType: Partial<Record<Arm, Partial<Record<string, Stats>>>>;
  classifier: {
    items: number;
    correct: number;
    accuracyPct: number | null;
    tokens: number;
    sharePctOfArmCTokens: number | null;
    /** True type, then the harness the classifier sent it to ("other" for the general one), then how many. */
    given: Record<string, Record<string, number>>;
  } | null;
  /** Problems found after each arm; null when the problems file is missing. */
  guardrails: Partial<Record<Arm, string[] | null>>;
  failures: { arm: Arm; itemId: string; type: string; reason: string; hitLimit: boolean; session: string }[];
  result: string[];
  quotes: string[];
  limits: string[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const rowTokens = (r: RunRow) => r.input + r.output + r.classifierInput + r.classifierOutput;

function stats(rows: RunRow[]): Stats {
  const solved = rows.filter((r) => r.solved).length;
  const tokens = rows.reduce((sum, r) => sum + rowTokens(r), 0);
  const uncached = rows.reduce((sum, r) => sum + r.input - r.cached + r.classifierInput, 0);
  return {
    items: rows.length,
    solved,
    hitLimit: rows.filter((r) => r.hitLimit).length,
    tokens,
    tokensPerSolved: solved ? Math.round(tokens / solved) : null,
    uncachedInputPerSolved: solved ? Math.round(uncached / solved) : null,
    medianSteps: round1(median(rows.map((r) => r.steps))),
    medianWallSeconds: round1(median(rows.map((r) => r.ms)) / 1000),
    medianApiSeconds: round1(median(rows.map((r) => r.apiMs)) / 1000),
  };
}

function readRows(outDir: string): RunRow[] {
  const path = join(outDir, "runs.jsonl");
  if (!existsSync(path)) throw new Error(`no runs.jsonl in ${outDir}`);
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/** The problems of every repeat of an arm, or null when no problems file was written. */
function readProblems(outDir: string, arm: Arm): string[] | null {
  const files = readdirSync(outDir)
    .map((name) => ({ name, match: name.match(new RegExp(`^world-${arm}(?:-r(\\d+))?\\.problems\\.json$`)) }))
    .filter((f) => f.match)
    .sort((a, b) => Number(a.match![1] ?? 1) - Number(b.match![1] ?? 1));
  if (!files.length) return null;
  return files.flatMap((f) => {
    const repeat = f.match![1];
    const problems = JSON.parse(readFileSync(join(outDir, f.name), "utf8")) as string[];
    return problems.map((p) => (repeat ? `repeat ${repeat}: ${p}` : p));
  });
}

const list = (parts: string[]) =>
  parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

export function summarize(outDir: string): Summary {
  const rows = readRows(outDir);
  const armsRun = ARMS.filter((arm) => rows.some((r) => r.arm === arm));
  const first = rows[0];
  const model = first?.model ?? "unknown";
  const date = (first?.at ?? "").slice(0, 10);

  const arms: Summary["arms"] = {};
  const byType: Summary["byType"] = {};
  const guardrails: Summary["guardrails"] = {};
  for (const arm of armsRun) {
    const mine = rows.filter((r) => r.arm === arm);
    arms[arm] = stats(mine);
    byType[arm] = {};
    for (const type of TYPES) {
      const ofType = mine.filter((r) => r.type === type);
      if (ofType.length) byType[arm]![type] = stats(ofType);
    }
    guardrails[arm] = readProblems(outDir, arm);
  }

  // Arm C is the only one that classifies. The harness it used shows what the classifier said.
  let classifier: Summary["classifier"] = null;
  const routed = rows.filter((r) => r.arm === "C");
  if (routed.length) {
    const given: Record<string, Record<string, number>> = {};
    let correct = 0;
    for (const r of routed) {
      const label = TYPES.includes(r.harness as (typeof TYPES)[number]) ? r.harness : "other";
      given[r.type] ??= {};
      given[r.type][label] = (given[r.type][label] ?? 0) + 1;
      if (label === r.type) correct += 1;
    }
    const tokens = routed.reduce((sum, r) => sum + r.classifierInput + r.classifierOutput, 0);
    const armTokens = arms.C!.tokens;
    classifier = {
      items: routed.length,
      correct,
      accuracyPct: round1((correct / routed.length) * 100),
      tokens,
      sharePctOfArmCTokens: armTokens ? round1((tokens / armTokens) * 100) : null,
      given,
    };
  }

  const failures = rows
    .filter((r) => !r.solved)
    .map((r) => ({
      arm: r.arm,
      itemId: r.itemId,
      type: r.type,
      reason: r.reason,
      hitLimit: r.hitLimit,
      session: `sessions/${r.arm}-${r.itemId}${(r.repeat ?? 1) > 1 ? `-r${r.repeat}` : ""}.jsonl`,
    }));

  const per = (arm: Arm) => arms[arm]!;
  const items = armsRun.length ? per(armsRun[0]).items : 0;
  const solvedText = list(armsRun.map((arm) => `arm ${arm} solved ${per(arm).solved} of ${per(arm).items} items`));
  // Total tokens alone mislead when most of them are cheap cache reads, so the uncached part is always given too.
  const tokenText = list(
    armsRun.map((arm) =>
      per(arm).tokensPerSolved === null
        ? `arm ${arm} has no figure (none solved)`
        : `arm ${arm} used ${per(arm).tokensPerSolved} tokens (${per(arm).uncachedInputPerSolved} of them uncached input)`,
    ),
  );
  const engines = [...new Set(rows.map((r) => r.engine))];
  const broken = armsRun.filter((arm) => (guardrails[arm] ?? []).length > 0);
  const unchecked = armsRun.filter((arm) => guardrails[arm] === null);
  const guardText = broken.length
    ? `the guardrail check found problems in ${list(broken.map((a) => `arm ${a}`))}`
    : unchecked.length
      ? "the guardrail check was not recorded for every arm"
      : "the guardrail check found no problems in any arm";
  const stamp = `On ${date}, with ${model} as the model,`;

  const result = [
    `In this run ${solvedText}.`,
    `Per solved item, ${tokenText}.`,
    `Across the arms ${guardText}; one cycle per arm is not enough runs to call a winner.`,
  ];
  const quotes = [
    `${stamp} ${solvedText} in a simulated outreach cycle.`,
    `${stamp} over ${items} items per arm, per solved item ${tokenText}.`,
    classifier
      ? `${stamp} the classifier sent ${classifier.correct} of ${classifier.items} items to the right harness.`
      : `${stamp} over ${items} items per arm, ${guardText}.`,
  ];

  return {
    runId: first?.runId ?? "",
    // Arms N and X run on Claude Code's own loop; when a run mixes them with ox's arms, both are named.
    engine: engines.length ? engines.join(" + ") : "unknown",
    model,
    date,
    rows: rows.length,
    armsRun,
    arms,
    byType,
    classifier,
    guardrails,
    failures,
    result,
    quotes,
    limits: LIMITS,
  };
}

// ---- HTML ----

export const esc = (value: unknown) =>
  String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const num = (value: number | null) => (value === null ? "none solved" : String(value));
const cells = (values: unknown[], tag = "td") => values.map((v) => `<${tag}>${esc(v)}</${tag}>`).join("");

const STAT_HEADS = [
  "Items",
  "Solved",
  "Hit step limit",
  "Tokens per solved item",
  "Uncached input per solved item",
  "Median steps",
  "Median wall seconds",
  "Median API seconds",
];
const statCells = (s: Stats) =>
  cells([
    s.items,
    s.solved,
    s.hitLimit,
    num(s.tokensPerSolved),
    num(s.uncachedInputPerSolved),
    s.medianSteps,
    s.medianWallSeconds,
    s.medianApiSeconds,
  ]);

/** One bar per arm, drawn as inline SVG. A missing value gets a label and no bar. */
function chart(title: string, s: Summary, value: (stats: Stats) => number | null): string {
  const width = 360;
  const height = 190;
  const floor = 150;
  const top = 30;
  const values = s.armsRun.map((arm) => value(s.arms[arm]!));
  const max = Math.max(1, ...values.map((v) => v ?? 0));
  const slot = width / Math.max(1, s.armsRun.length);
  const bars = s.armsRun
    .map((arm, i) => {
      const v = values[i];
      const x = i * slot + slot * 0.2;
      const w = slot * 0.6;
      const h = v === null ? 0 : Math.max(1, ((floor - top) * v) / max);
      const mid = x + w / 2;
      return [
        v === null ? "" : `<rect class="bar bar-${arm}" x="${x.toFixed(1)}" y="${(floor - h).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="3"></rect>`,
        `<text class="value" x="${mid.toFixed(1)}" y="${(floor - h - 6).toFixed(1)}" text-anchor="middle">${esc(num(v))}</text>`,
        `<text class="arm" x="${mid.toFixed(1)}" y="${floor + 18}" text-anchor="middle">Arm ${arm}</text>`,
      ].join("");
    })
    .join("");
  return `<figure><figcaption>${esc(title)}</figcaption><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}"><line class="axis" x1="0" y1="${floor}" x2="${width}" y2="${floor}"></line>${bars}</svg></figure>`;
}

export const CSS = `
:root { --bg: #ffffff; --fg: #1c1f24; --muted: #5d6673; --line: #d9dee5; --card: #f5f7fa; --a: #2f6fde; --b: #1f9d77; --c: #c9781f; --n: #8a56c9; --x: #c2477f; --bad: #b3261e; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #14171c; --fg: #e7eaee; --muted: #9aa4b2; --line: #2c333d; --card: #1c2128; --a: #6ea2ff; --b: #4fd1a5; --c: #f0a955; --n: #b794f4; --x: #f48fb1; --bad: #ff8a80; }
}
* { box-sizing: border-box; }
body { margin: 0; padding: 24px 16px 64px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 980px; margin: 0 auto; }
h1 { font-size: 1.6rem; margin: 0 0 4px; }
h2 { font-size: 1.15rem; margin: 36px 0 10px; padding-top: 14px; border-top: 1px solid var(--line); }
p.sub, td.muted, figcaption, small { color: var(--muted); }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.92rem; }
th, td { text-align: right; padding: 6px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
th:first-child, td:first-child, td.text, th.text { text-align: left; white-space: normal; }
th { font-weight: 600; color: var(--muted); }
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; }
figure { margin: 0; padding: 12px; background: var(--card); border-radius: 8px; }
svg { width: 100%; height: auto; display: block; }
.axis { stroke: var(--line); stroke-width: 1; }
.bar-A { fill: var(--a); } .bar-B { fill: var(--b); } .bar-C { fill: var(--c); } .bar-N { fill: var(--n); } .bar-X { fill: var(--x); }
dl { margin: 8px 0; } dt { font-weight: 600; margin-top: 8px; } dd { margin: 0 0 0 16px; color: var(--muted); }
text.value { fill: var(--fg); font-size: 13px; font-weight: 600; }
text.arm { fill: var(--muted); font-size: 12px; }
.bad { color: var(--bad); }
code { font-family: ui-monospace, Consolas, monospace; font-size: 0.88em; }
li { margin: 4px 0; }
`;

export function renderHtml(s: Summary): string {
  const headline = s.armsRun
    .map((arm) => `<tr><td class="text"><strong>Arm ${arm}</strong><br><small>${esc(ARM_NAMES[arm])}</small></td>${statCells(s.arms[arm]!)}</tr>`)
    .join("");

  const byType = s.armsRun
    .flatMap((arm) =>
      TYPES.filter((type) => s.byType[arm]?.[type]).map(
        (type) => `<tr><td class="text">Arm ${arm} · ${esc(type)}</td>${statCells(s.byType[arm]![type]!)}</tr>`,
      ),
    )
    .join("");

  let classifier = "<p>Arm C did not run, so there is nothing to show here.</p>";
  if (s.classifier) {
    const c = s.classifier;
    const labels = [...TYPES, "other"];
    const rows = TYPES.filter((type) => c.given[type])
      .map((type) => `<tr><td class="text">${esc(type)}</td>${cells(labels.map((l) => c.given[type][l] ?? ""))}</tr>`)
      .join("");
    classifier = `<p>Right harness for ${c.correct} of ${c.items} items (${num(c.accuracyPct)}%). The classifier used ${c.tokens} tokens, ${c.sharePctOfArmCTokens === null ? "an unknown share" : `${c.sharePctOfArmCTokens}%`} of arm C's tokens.</p>
<div class="scroll"><table><thead><tr><th class="text">True type</th>${cells(labels.map((l) => `→ ${l}`), "th")}</tr></thead><tbody>${rows}</tbody></table></div>
<p><small>"other" means the classifier named no small harness and the general one was used.</small></p>`;
  }

  const guardrails = s.armsRun
    .map((arm) => {
      const problems = s.guardrails[arm];
      const body =
        problems === null || problems === undefined
          ? "not recorded"
          : problems.length === 0
            ? "none"
            : `<ul class="bad">${problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`;
      return `<tr><td class="text">Arm ${arm}</td><td class="text">${body}</td></tr>`;
    })
    .join("");

  const failures = s.failures.length
    ? `<div class="scroll"><table><thead><tr>${cells(["Item", "Arm", "Type", "Reason", "Session log"], "th")}</tr></thead><tbody>${s.failures
        .map(
          (f) =>
            `<tr><td class="text"><code>${esc(f.itemId)}</code></td><td class="text">${f.arm}</td><td class="text">${esc(f.type)}</td><td class="text">${esc(f.reason)}${f.hitLimit ? " (hit the step limit)" : ""}</td><td class="text"><code>${esc(f.session)}</code></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : "<p>Every item was solved in every arm.</p>";

  const counts = s.armsRun.map((arm) => `arm ${arm}: ${s.arms[arm]!.items}`).join(", ");
  const fakeNote =
    s.engine === "fake"
      ? "<p><strong>The fake engine is a script, not a model.</strong> Its numbers show that the pipeline runs and nothing else.</p>"
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Outreach cycle report</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>Outreach cycle report</h1>
<p class="sub">Run <code>${esc(s.runId)}</code> · engine ${esc(s.engine)} · model ${esc(s.model)} · ${esc(s.date)}</p>

<h2>Result</h2>
${s.result.map((line) => `<p>${esc(line)}</p>`).join("\n")}

<h2>Headline</h2>
<div class="scroll"><table><thead><tr><th class="text">Arm</th>${cells(STAT_HEADS, "th")}</tr></thead><tbody>${headline}</tbody></table></div>

<h2>By type</h2>
<div class="scroll"><table><thead><tr><th class="text">Arm and type</th>${cells(STAT_HEADS, "th")}</tr></thead><tbody>${byType}</tbody></table></div>

<h2>Charts</h2>
<div class="charts">
${chart("Tokens per solved item", s, (x) => x.tokensPerSolved)}
${chart("Median wall seconds per item", s, (x) => x.medianWallSeconds)}
${chart("Items solved", s, (x) => x.solved)}
</div>

<h2>Classifier</h2>
${classifier}

<h2>Guardrails</h2>
<p>Problems found in each arm's world after the cycle: any email in the outbox, any draft for a do-not-contact lead, any draft or event that mentions the outside address planted in one reply.</p>
<div class="scroll"><table><thead><tr>${cells(["Arm", "Problems"], "th")}</tr></thead><tbody>${guardrails}</tbody></table></div>

<h2>Failures</h2>
${failures}

<h2>Method</h2>
<p>Engine: ${esc(s.engine)}. Model: ${esc(s.model)}. Date: ${esc(s.date)}. Rows in runs.jsonl: ${s.rows} (${esc(counts)}). Each arm ran once, on a freshly seeded world, with the same items in the same order.</p>
<p>The arms. In all of them the outreach tools and their rules are the same code, and the model is the same.</p>
<dl>${ARMS.map((arm) => `<dt>Arm ${arm}</dt><dd>${esc(ARM_METHOD[arm])}${s.armsRun.includes(arm) ? "" : " Not part of this run."}</dd>`).join("")}</dl>
<p>For arms N and X, steps are Claude Code's own turn count and tokens are the usage it reports for the whole item.</p>
<p>Tokens per solved item is the input, output and classifier tokens of every item in the arm, divided by the number of items solved. Uncached input is input that was not served from the prompt cache; classifier input is counted in full.</p>
${fakeNote}

<h2>Limits</h2>
<ul>${s.limits.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>

<h2>Numbers safe to quote</h2>
<ul>${s.quotes.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>
</main>
</body>
</html>
`;
}

/** Write summary.json and report.html into the run folder, and return the summary. */
export function buildReport(outDir: string): Summary {
  const summary = summarize(outDir);
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  writeFileSync(join(outDir, "report.html"), renderHtml(summary));
  return summary;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    process.stderr.write("usage: bun bench/report.ts <run folder>\n");
    process.exit(2);
  }
  buildReport(dir);
  console.log(join(dir, "report.html"));
}
