// Arm F: the runner calls the read tools itself and puts their results in the job prompt,
// so the model's steps go to the one write it has to make.
import type { ExtraTool } from "../../ox-ts/src/tools";
import type { Item, ItemType } from "./items";

/** Where the request ends and the fetched data begins in a prefetched prompt. */
export const PREFETCH_HEADING = "Data already fetched for you:";

/** The tools the runner calls before the model starts, by job type. Triage needs none. */
export const PREFETCHED: Record<ItemType, string[]> = {
  triage: [],
  first_touch: ["lead_get", "research", "voice_examples"],
  follow_up: ["lead_get", "voice_examples"],
  report: ["lead_list", "lead_get"],
};

const block = (title: string, output: string) => `--- ${title} ---\n${output.trim()}`;

/** The fetched data as text to add after the request; empty for triage. */
export async function prefetchText(item: Item, tools: Record<string, ExtraTool>): Promise<string> {
  const run = async (name: string, args: Record<string, unknown>) => (await tools[name].run(args)).output;
  const parts: string[] = [];
  let header = "";
  if (item.type === "first_touch" || item.type === "follow_up") {
    const email = item.leadEmail ?? "";
    const record = await run("lead_get", { email });
    header = companyLine(record);
    parts.push(block("lead_get", record));
    if (item.type === "first_touch") parts.push(block("research", await run("research", { email })));
    parts.push(block("voice_examples", await run("voice_examples", {})));
  } else if (item.type === "report") {
    const list = await run("lead_list", { stage: "hot" });
    parts.push(block("lead_list stage=hot", list));
    let hot: { email?: string }[] = [];
    try {
      hot = JSON.parse(list);
    } catch {
      // A list that is not JSON is passed on as it is; there is nothing to look up.
    }
    for (const lead of Array.isArray(hot) ? hot : []) {
      if (lead.email) parts.push(block(`lead_get ${lead.email}`, await run("lead_get", { email: lead.email })));
    }
  }
  return parts.length ? `\n\n${PREFETCH_HEADING}\n\n${header}${parts.join("\n\n")}` : "";
}

/** Leads a draft job's data, so the company the email must name is the first thing the model reads. */
export const COMPANY_LINE = "Company to name in the email, spelt exactly like this:";

function companyLine(record: string): string {
  try {
    const company = JSON.parse(record)?.company;
    return typeof company === "string" && company.trim() ? `${COMPANY_LINE} ${company}\n\n` : "";
  } catch {
    // A record that is not JSON is still given in full below.
    return "";
  }
}

/** The text of one fetched block in a prompt, or null when it is not there. */
export function prefetchedBlock(prompt: string, title: string): string | null {
  const start = prompt.indexOf(`--- ${title} ---\n`);
  if (start < 0) return null;
  const from = start + title.length + 9;
  const end = prompt.indexOf("\n\n--- ", from);
  return prompt.slice(from, end < 0 ? undefined : end);
}
