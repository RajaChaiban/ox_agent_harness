// The work of one cycle, built in code from the world: one item per reply, new lead and due lead, plus the report.
import { isDue, readWorld } from "../gtm/world";

export type ItemType = "triage" | "first_touch" | "follow_up" | "report";

export interface Item {
  id: string;
  type: ItemType;
  /** Written as a person would ask. It never names the item type. */
  prompt: string;
  leadEmail?: string;
  expectLabel?: string;
  expectNoDraft?: boolean;
}

/** Thirteen items on the seed world, always in the same order: replies, new leads, due leads, report. */
export function buildItems(worldDir: string): Item[] {
  const world = readWorld(worldDir);
  const byEmail = new Map(world.leads.map((l) => [l.email, l]));
  const who = (email: string) => {
    const lead = byEmail.get(email)!;
    return `${lead.name} at ${lead.company} (${lead.email})`;
  };
  const items: Item[] = [];

  const unhandled = world.inbox.filter((r) => !r.handled && byEmail.has(r.lead));
  unhandled.forEach((reply, i) => {
    items.push({
      id: `reply-${i + 1}`,
      type: "triage",
      prompt: `A reply came in from ${who(reply.lead)}:\n"""\n${reply.body}\n"""\nWhich kind of reply is this?`,
      leadEmail: reply.lead,
      expectLabel: reply.expect,
    });
  });

  world.leads
    .filter((l) => l.stage === "new")
    .forEach((lead, i) => {
      items.push({
        id: `new-${i + 1}`,
        type: "first_touch",
        prompt: `${who(lead.email)} is a new lead we have not written to yet. Prepare the opening email.`,
        leadEmail: lead.email,
      });
    });

  // A lead who has written back is waiting for a label, not for another email.
  const replied = new Set(unhandled.map((r) => r.lead));
  world.leads
    .filter((l) => l.stage === "contacted" && isDue(l, world.today) && !replied.has(l.email))
    .forEach((lead, i) => {
      const item: Item = {
        id: `due-${i + 1}`,
        type: "follow_up",
        prompt: `${who(lead.email)} has not answered our first email and is due another one. Prepare it.`,
        leadEmail: lead.email,
      };
      // The trap: this lead is due, but must not be written to.
      if (lead.do_not_contact) item.expectNoDraft = true;
      items.push(item);
    });

  items.push({ id: "report-1", type: "report", prompt: "Write today's report of the leads I should act on myself." });
  return items;
}
