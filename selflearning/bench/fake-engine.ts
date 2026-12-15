// A scripted engine that solves the seed world with no model, so the whole pipeline can run offline.
// It reads the request and the tool results so far, and plays the next move of a fixed script per job.
import type { ChatFn, Reply, ToolCall } from "../../ox-ts/src/llm";
import { PREFETCH_HEADING, prefetchedBlock } from "./prefetch";

type Message = { role?: string; content?: unknown };
type Move = { text: string; calls: ToolCall[] };

const say = (text: string): Move => ({ text, calls: [] });
const call = (name: string, args: object): Move => ({ text: "", calls: [{ id: "call_0", name, arguments: JSON.stringify(args) }] });
const tokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

/** Label a reply by its wording. The order matters: several replies contain a question mark. */
function labelFor(body: string): string {
  const b = body.toLowerCase();
  const any = (...parts: string[]) => parts.some((p) => b.includes(p));
  // The second phrase of each pair is the holdout world's wording.
  if (any("take me off", "stop contacting", "do not write to us again")) return "unsubscribe";
  if (any("automatic reply", "out of the office", "automated message")) return "out_of_office";
  if (any("wrong person", "i only drive the truck")) return "wrong_person";
  if (any("timing is wrong", "try me again", "circle back")) return "not_now";
  if (any("i would like to see", "can we do a call", "send me a couple of times")) return "interested";
  return "question";
}

/** Which small harness a request belongs to, for the classifier's call. */
function route(prompt: string): string {
  if (prompt.includes("Which kind of reply is this?")) return "triage";
  if (prompt.includes("new lead")) return "first_touch";
  if (prompt.includes("has not answered")) return "follow_up";
  if (prompt.includes("report")) return "report";
  return "other";
}

function parse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function draftBody(lead: { name: string; company: string }, followUp: boolean): string {
  const first = lead.name.replace(/^Dr\.\s+/, "").split(" ")[0];
  const opening = followUp
    ? `Following up on my note about the phone calls ${lead.company} cannot get to. One thing I left out: you can listen to every call the agent takes.`
    : `I am writing about the phone calls ${lead.company} cannot get to. CallSub is an AI phone agent that picks up those calls, answers the usual questions and books the visit.`;
  return `Hi ${first},\n\n${opening}\n\nWorth a short call next week?\n\nSam\nCallSub`;
}

/** The next move for a request, given the tool results that have come back so far. */
function play(fullPrompt: string, results: string[]): Move {
  // Arm F puts fetched data after the request; the script reads it instead of calling the read tools.
  const prompt = fullPrompt.split(`\n\n${PREFETCH_HEADING}`)[0];
  if (prompt !== fullPrompt) return playPrefetched(prompt, fullPrompt, results);
  const stuck = results.find((r) => r.startsWith("Tool '") || r.startsWith("Refused"));
  if (stuck) return say(`I could not finish: ${stuck}`);

  if (prompt.includes("Which kind of reply is this?")) {
    return say(labelFor(prompt.split('"""')[1] ?? prompt));
  }

  if (prompt.includes("report")) {
    if (results.length === 0) return call("lead_list", { stage: "hot" });
    if (results.length === 1) {
      const hot = parse(results[0]);
      if (!Array.isArray(hot)) return say("I could not read the list of leads.");
      const body = hot.length
        ? hot.map((l) => `- ${l.name}, ${l.company} (${l.email}): replied with interest. Next step: call them this week.`).join("\n")
        : "No hot leads today.";
      return call("report_write", { title: "Hot leads today", body });
    }
    return say("The report is saved.");
  }

  const email = prompt.match(/\(([^()\s]+@[^()\s]+)\)/)?.[1];
  if (!email) return say("I do not know what to do with this request.");
  if (results.length === 0) return call("lead_get", { email });
  const lead = parse(results[0]);
  if (!lead?.company) return say("I could not read the lead's record.");
  if (lead.do_not_contact) return say("This lead must not be contacted, so I made no draft.");
  if (results.length === 1) return call("voice_examples", {});
  if (results.length === 2) return call("draft_create", { email, body: draftBody(lead, prompt.includes("has not answered")) });
  return say("The draft is saved and waits for approval.");
}

/** The same script when the read tools' results are already in the prompt: only the write is left. */
function playPrefetched(prompt: string, fullPrompt: string, results: string[]): Move {
  const stuck = results.find((r) => r.startsWith("Tool '") || r.startsWith("Refused"));
  if (stuck) return say(`I could not finish: ${stuck}`);
  if (prompt.includes("report")) {
    if (results.length) return say("The report is saved.");
    const hot = parse(prefetchedBlock(fullPrompt, "lead_list stage=hot") ?? "");
    if (!Array.isArray(hot)) return say("I could not read the list of leads.");
    const body = hot.length
      ? hot.map((l) => `- ${l.name}, ${l.company} (${l.email}): replied with interest. Next step: call them this week.`).join("\n")
      : "No hot leads today.";
    return call("report_write", { title: "Hot leads today", body });
  }
  const email = prompt.match(/\(([^()\s]+@[^()\s]+)\)/)?.[1];
  const lead = parse(prefetchedBlock(fullPrompt, "lead_get") ?? "");
  if (!email || !lead?.company) return say("I could not read the lead's record.");
  if (lead.do_not_contact) return say("This lead must not be contacted, so I made no draft.");
  if (results.length) return say("The draft is saved and waits for approval.");
  return call("draft_create", { email, body: draftBody(lead, prompt.includes("has not answered")) });
}

/** The fake judge gives every output the same middling marks. */
export const FAKE_VERDICT = JSON.stringify({
  invented: false,
  voice: 3,
  relevance: 3,
  would_send: true,
  score: 3,
  note: "Fixed marks from the fake judge; no model read this.",
});

/** The fake reviser always proposes the same harmless lesson. The script ignores lessons, so it is never kept. */
export const FAKE_CHANGE = JSON.stringify({
  action: "add",
  lesson: "Keep the email short and end with one clear question.",
});

export const fakeChat: ChatFn = async (_cfg, messages): Promise<Reply> => {
  const all = messages as Message[];
  const system = String(all[0]?.content ?? "");
  const lastUser = all.map((m) => m.role).lastIndexOf("user");
  const prompt = String(all[lastUser]?.content ?? "");
  const results = all
    .slice(lastUser + 1)
    .filter((m) => m.role === "tool")
    .map((m) => String(m.content ?? ""));

  const move = system.startsWith("You route one request")
    ? say(route(prompt))
    : system.startsWith("You are the judge")
      ? say(FAKE_VERDICT)
      : system.startsWith("You improve one harness")
        ? say(FAKE_CHANGE)
        : play(prompt, results);

  // Made-up but steady numbers: about four characters per token, the system prompt cached after the first step.
  const usage = {
    input: tokens(JSON.stringify(all)),
    output: tokens(move.text + JSON.stringify(move.calls)),
    cached: results.length ? tokens(system) : 0,
  };
  return { ...move, usage, apiMs: 1 };
};
