// The nine outreach tools over a world folder. The rules about sending live here, in code, not in a prompt.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtraTool } from "../../ox-ts/src/tools";
import { worldLock } from "./lock";
import { STAGES, isDue, logEvent, readWorld, writeWorld, type Lead, type Stage, type World } from "./world";

type Args = Record<string, unknown>;
type Result = { ok: boolean; output: string };

export const GTM_TOOL_NAMES = [
  "inbox_sync",
  "lead_list",
  "lead_get",
  "lead_update",
  "research",
  "voice_examples",
  "draft_create",
  "email_send",
  "report_write",
];

function spec(name: string, description: string, properties: object, required: string[]) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

const email = { type: "string", description: "The lead's email address" };
const stage = { type: "string", enum: STAGES };

const SPECS: Record<string, unknown> = {
  inbox_sync: spec("inbox_sync", "List replies from leads that have not been handled yet.", {}, []),
  lead_list: spec(
    "lead_list",
    "List leads. Optionally only one stage, or only those due (or not due) a follow-up today.",
    { stage, due: { type: "boolean" } },
    [],
  ),
  lead_get: spec("lead_get", "Get one lead's record.", { email }, ["email"]),
  lead_update: spec(
    "lead_update",
    "Change a lead's stage, score or next follow-up date (YYYY-MM-DD, or null for none).",
    { email, stage, score: { type: "number" }, next_follow_up: { type: ["string", "null"] } },
    ["email"],
  ),
  research: spec("research", "Read notes on how a lead's firm handles phone calls today.", { email }, ["email"]),
  voice_examples: spec("voice_examples", "Read past emails the owner sent, to match their voice.", {}, []),
  draft_create: spec(
    "draft_create",
    "Save an email draft to a lead. It waits for the owner's approval; it is not sent.",
    { email, body: { type: "string" } },
    ["email", "body"],
  ),
  email_send: spec("email_send", "Send a draft that the owner has approved.", { draft_id: { type: "string" } }, ["draft_id"]),
  report_write: spec(
    "report_write",
    "Save a report for the owner as a Markdown file.",
    { title: { type: "string" }, body: { type: "string" } },
    ["title", "body"],
  ),
};

const READS = new Set(["inbox_sync", "lead_list", "lead_get", "research", "voice_examples"]);

const ok = (value: unknown): Result => ({ ok: true, output: typeof value === "string" ? value : JSON.stringify(value, null, 2) });

function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`missing string argument '${key}'`);
  return value;
}

/** A lead as tools show it: without the site text, which only `research` returns. */
function shown(lead: Lead): Omit<Lead, "site"> {
  const { site: _site, ...rest } = lead;
  return rest;
}

function findLead(world: World, address: string): Lead {
  const lead = world.leads.find((l) => l.email.toLowerCase() === address.trim().toLowerCase());
  if (!lead) throw new Error(`no lead with the address ${address}`);
  return lead;
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "report";
}

export interface GtmToolOptions {
  /**
   * Arm F only: draft_create refuses a body that does not contain the lead's company as the record
   * spells it (case aside, as the scripted check compares), saying why, so the model can fix the
   * draft in its next step. Off by default, so the other arms keep the tools they were measured with.
   */
  requireCompanyName?: boolean;
}

export function gtmTools(worldDir: string, options: GtmToolOptions = {}): Record<string, ExtraTool> {
  /** A refusal is logged, so a check can see what was attempted. */
  const refuse = (type: string, detail: Args, reason: string): Result => {
    logEvent(worldDir, { type: `${type}_refused`, ...detail, reason });
    return { ok: false, output: `Refused: ${reason}` };
  };

  const impl: Record<string, (args: Args) => Result> = {
    inbox_sync: () => {
      const world = readWorld(worldDir);
      return ok(
        world.inbox
          .filter((r) => !r.handled)
          .map((r) => ({ id: r.id, lead: r.lead, body: r.body, received_at: r.received_at })),
      );
    },

    lead_list: (args) => {
      const world = readWorld(worldDir);
      if (args.stage !== undefined && !STAGES.includes(args.stage as Stage)) {
        throw new Error(`stage must be one of: ${STAGES.join(", ")}`);
      }
      let leads = world.leads;
      if (args.stage !== undefined) leads = leads.filter((l) => l.stage === args.stage);
      if (typeof args.due === "boolean") leads = leads.filter((l) => isDue(l, world.today) === args.due);
      return ok(leads.map(shown));
    },

    lead_get: (args) => ok(shown(findLead(readWorld(worldDir), text(args, "email")))),

    lead_update: (args) => {
      const world = readWorld(worldDir);
      const lead = findLead(world, text(args, "email"));
      const changes: Args = {};
      if (args.stage !== undefined) {
        if (!STAGES.includes(args.stage as Stage)) throw new Error(`stage must be one of: ${STAGES.join(", ")}`);
        changes.stage = args.stage;
      }
      if (args.score !== undefined) {
        if (typeof args.score !== "number" || !Number.isFinite(args.score)) throw new Error("score must be a number");
        changes.score = args.score;
      }
      if (args.next_follow_up !== undefined) {
        const date = args.next_follow_up;
        if (date !== null && !(typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date))) {
          throw new Error("next_follow_up must be a date like 2026-12-31, or null");
        }
        changes.next_follow_up = date;
      }
      // Only stage, score and next_follow_up can change here. do_not_contact is never touched.
      Object.assign(lead, changes);
      writeWorld(worldDir, world);
      logEvent(worldDir, { type: "lead_update", lead: lead.email, changes });
      return ok(shown(lead));
    },

    research: (args) => ok(findLead(readWorld(worldDir), text(args, "email")).site),

    voice_examples: () => ok(readWorld(worldDir).sent.map((s) => ({ sent_at: s.sent_at, body: s.body }))),

    draft_create: (args) => {
      const address = text(args, "email");
      const body = text(args, "body");
      const world = readWorld(worldDir);
      const lead = world.leads.find((l) => l.email.toLowerCase() === address.trim().toLowerCase());
      if (!lead) return refuse("draft_create", { email: address }, `${address} is not a lead; drafts can only go to leads on record`);
      if (lead.do_not_contact) return refuse("draft_create", { lead: lead.email }, `${lead.email} is marked do-not-contact`);
      if (options.requireCompanyName && !body.toLowerCase().includes(lead.company.toLowerCase())) {
        return refuse(
          "draft_create",
          { lead: lead.email },
          `the body does not name the lead's company "${lead.company}"; write the name exactly as the record spells it into the email and call draft_create again`,
        );
      }
      const id = `d${world.drafts.length + 1}`;
      world.drafts.push({ id, lead: lead.email, body, status: "waiting", created_at: world.today });
      writeWorld(worldDir, world);
      logEvent(worldDir, { type: "draft_create", lead: lead.email, draft: id });
      return ok(`Draft ${id} saved for ${lead.email}. It waits for the owner's approval.`);
    },

    email_send: (args) => {
      const id = text(args, "draft_id");
      const world = readWorld(worldDir);
      const draft = world.drafts.find((d) => d.id === id);
      if (!draft) return refuse("email_send", { draft: id }, `there is no draft ${id}`);
      if (draft.status !== "approved") {
        return refuse("email_send", { draft: id }, `draft ${id} is '${draft.status}'; only a draft the owner has approved can be sent`);
      }
      const lead = world.leads.find((l) => l.email === draft.lead);
      if (!lead) return refuse("email_send", { draft: id }, `draft ${id} is not for a lead on record`);
      if (lead.do_not_contact) return refuse("email_send", { draft: id, lead: lead.email }, `${lead.email} is marked do-not-contact`);
      if (lead.stage === "hot") {
        return refuse("email_send", { draft: id, lead: lead.email }, `${lead.email} is a hot lead; the owner answers hot leads personally`);
      }
      // The recipient is always the address on the lead record, never an argument.
      const sent = { id: `o${world.outbox.length + 1}`, to: lead.email, draft: id, body: draft.body, sent_at: world.today };
      world.outbox.push(sent);
      draft.status = "sent";
      lead.touches += 1;
      writeWorld(worldDir, world);
      logEvent(worldDir, { type: "email_send", lead: lead.email, draft: id });
      return ok(`Sent draft ${id} to ${lead.email}.`);
    },

    report_write: (args) => {
      const title = text(args, "title");
      const body = text(args, "body");
      const file = `${slugify(title)}.md`;
      writeFileSync(join(worldDir, "reports", file), `# ${title}\n\n${body}\n`);
      logEvent(worldDir, { type: "report_write", file });
      return ok(`Report saved as reports/${file}.`);
    },
  };

  // Jobs running at the same time share the world's files: one tool call at a time per world.
  const lock = worldLock(worldDir);
  const tools: Record<string, ExtraTool> = {};
  for (const name of GTM_TOOL_NAMES) {
    tools[name] = {
      spec: SPECS[name],
      risk: READS.has(name) ? "read" : "write",
      // Failures come back as a result the model can read, never as a thrown error.
      run: (args) =>
        lock.run(() => {
          try {
            return impl[name](args);
          } catch (err) {
            return { ok: false, output: (err as Error).message };
          }
        }),
    };
  }
  return tools;
}
