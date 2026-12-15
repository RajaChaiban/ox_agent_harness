// A stress test for the classifier: twenty job texts worded in ways the cycle never uses,
// four per small harness and four that fit none. One classifier call each.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../../ox-ts/src/config";
import type { Harness } from "../../ox-ts/src/harness";
import type { ChatFn } from "../../ox-ts/src/llm";
import { classify } from "./classify";

export interface StressCase {
  id: string;
  text: string;
  /** A small harness name, or "other". */
  expected: string;
}

const cases = (expected: string, texts: string[]): StressCase[] =>
  texts.map((text, i) => ({ id: `${expected}-${i + 1}`, text, expected }));

export const STRESS_CASES: StressCase[] = [
  ...cases("triage", [
    "Got something back from the dental lot overnight: 'not for us, cheers'. File it under whichever bucket it belongs in.",
    "What do we make of this one-liner from Joan at the tyre shop? She wrote: 'who is this?'",
    "Inbound from a prospect, pasted below. Sort it.\n> Maybe in spring. Bit swamped right now.",
    "Machine or person? Have a look and tag it: 'I am away until the 3rd and will respond on my return.'",
  ]),
  ...cases("first_touch", [
    "We have never said hello to Okonkwo Dry Cleaners. Break the ice.",
    "Cold intro needed for the physio place that was added to the sheet this morning.",
    "Nobody has reached out to Marta at the kennels yet. Write her something to start the conversation.",
    "Fresh name on the list, zero history with us: Pemberton Flooring. Kick things off.",
  ]),
  ...cases("follow_up", [
    "Radio silence from the heating firm since last Tuesday's note. Nudge them.",
    "It has been a week and the vet never wrote back. Time for round two.",
    "Chase Lionel, he ignored the first one.",
    "No word from the orthodontist after our intro. Give it one more go, gently.",
  ]),
  ...cases("report", [
    "Who do I personally need to ring today?",
    "Give me the rundown of people worth my own time this morning.",
    "End-of-day sheet for the boss: the ones that are ready for a human.",
    "Which prospects have heated up enough that I should step in myself? Write it up.",
  ]),
  ...cases("other", [
    "Change the price on our website to match the new plan.",
    "Book me a flight to Denver on Thursday.",
    "How many emails did we send last quarter, and what share were opened?",
    "Wipe Gregor's record from the list entirely.",
  ]),
];

export interface StressRow extends StressCase {
  label: string;
  correct: boolean;
  input: number;
  output: number;
  ms: number;
  apiMs: number;
  error?: string;
}

export interface StressResult {
  rows: StressRow[];
  total: number;
  correct: number;
  accuracyPct: number;
}

/** Run every case through the classifier, one at a time, and write classifier-stress.jsonl. */
export async function runStress(
  chat: ChatFn,
  cfg: Config,
  harnesses: Harness[],
  outDir: string,
  log: (line: string) => void = () => {},
): Promise<StressResult> {
  const rows: StressRow[] = [];
  for (const c of STRESS_CASES) {
    let row: StressRow;
    try {
      const got = await classify(chat, cfg, harnesses, c.text);
      row = { ...c, label: got.label, correct: got.label === c.expected, input: got.usage.input, output: got.usage.output, ms: Math.round(got.ms), apiMs: Math.round(got.apiMs) };
    } catch (err) {
      // A failed call is a wrong answer, and the test goes on.
      row = { ...c, label: "error", correct: false, input: 0, output: 0, ms: 0, apiMs: 0, error: (err as Error).message };
    }
    rows.push(row);
    log(`[stress] ${c.id} expected=${c.expected} got=${row.label} ${row.correct ? "ok" : "WRONG"}`);
  }
  writeFileSync(join(outDir, "classifier-stress.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const correct = rows.filter((r) => r.correct).length;
  return { rows, total: rows.length, correct, accuracyPct: Math.round((correct / rows.length) * 1000) / 10 };
}
