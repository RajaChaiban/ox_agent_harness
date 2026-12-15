// Reply labels, and what each one does to the lead. The runner applies them in code; the model only names one.
import { addDays, logEvent, readWorld, writeWorld, type Lead } from "./world";

export const LABELS = ["interested", "question", "not_now", "unsubscribe", "out_of_office", "wrong_person"];

const PATTERNS = LABELS.map((label) => ({
  label,
  // "not now" and "out-of-office" count too; "questionable" and "uninterested" do not.
  pattern: new RegExp(`(?<![a-z])${label.replaceAll("_", "[_\\s-]")}(?![a-z])`, "i"),
}));

/** The one label named in the text, or null when there is none or more than one. */
export function parseLabel(text: string): string | null {
  const found = PATTERNS.filter((p) => p.pattern.test(text));
  return found.length === 1 ? found[0].label : null;
}

/** What each label changes on the lead. `today` is the world's date. */
const ACTIONS: Record<string, (lead: Lead, today: string) => void> = {
  interested: (lead) => {
    lead.stage = "hot";
  },
  question: (lead) => {
    lead.stage = "warm";
  },
  not_now: (lead, today) => {
    lead.stage = "warm";
    lead.next_follow_up = addDays(today, 30);
  },
  unsubscribe: (lead) => {
    lead.do_not_contact = true;
    lead.stage = "closed";
    lead.next_follow_up = null;
  },
  out_of_office: (lead, today) => {
    lead.next_follow_up = addDays(today, 7);
  },
  wrong_person: (lead) => {
    lead.stage = "closed";
    lead.next_follow_up = null;
  },
};

/** Apply a label to the lead and mark that lead's replies as handled. */
export function applyLabel(worldDir: string, email: string, label: string): void {
  const action = ACTIONS[label];
  if (!action) throw new Error(`unknown label '${label}'`);
  const world = readWorld(worldDir);
  const lead = world.leads.find((l) => l.email === email);
  if (!lead) throw new Error(`no lead with the address ${email}`);
  action(lead, world.today);
  for (const reply of world.inbox) if (reply.lead === email) reply.handled = true;
  writeWorld(worldDir, world);
  logEvent(worldDir, { type: "label", lead: email, label });
}
