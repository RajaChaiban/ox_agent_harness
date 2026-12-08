// The classifier: one model call with no tools that names the small harness a request belongs to.
import type { Config } from "../../ox-ts/src/config";
import type { Harness } from "../../ox-ts/src/harness";
import type { ChatFn, Usage } from "../../ox-ts/src/llm";

export interface Classified {
  /** A harness name, or "other" when the answer was anything else. */
  label: string;
  usage: Usage;
  apiMs: number;
  ms: number;
}

/** Built from the harness descriptions only. Same harnesses, same bytes. */
export function classifierPrompt(harnesses: Harness[]): string {
  return [
    "You route one request to the harness that should handle it. The harnesses are:",
    ...harnesses.map((h) => `${h.name}: ${h.description}`),
    "Answer with one word: one of these names, or other.",
  ].join("\n");
}

export async function classify(chat: ChatFn, cfg: Config, harnesses: Harness[], text: string): Promise<Classified> {
  const started = performance.now();
  const messages = [
    { role: "system", content: classifierPrompt(harnesses) },
    { role: "user", content: text },
  ];
  const reply = await chat(cfg, messages, []);
  const answer = reply.text.toLowerCase();
  // A name counts on its own or inside a sentence, but not as part of a longer word; two names are no answer.
  const named = harnesses
    .map((h) => h.name)
    .filter((name) => new RegExp(`(?<![a-z_])${name.toLowerCase()}(?![a-z_])`).test(answer));
  return {
    label: named.length === 1 ? named[0] : "other",
    usage: reply.usage,
    apiMs: reply.apiMs ?? 0,
    ms: performance.now() - started,
  };
}
