import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GTM_TOOL_NAMES, gtmTools } from "../gtm/tools";
import { readEvents, readWorld, seedWorld, writeWorld } from "../gtm/world";

const root = mkdtempSync(join(tmpdir(), "gtm-tools-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const dir = join(root, "world");
const tools = gtmTools(dir);
const call = (name: string, args: Record<string, unknown> = {}) => tools[name].run(args);
const json = async (name: string, args: Record<string, unknown> = {}) => JSON.parse((await call(name, args)).output);

const NEW = "priya.raman@northwind-dental.example";
const DUE = "tom@cedar-ridge-hvac.example";
const BLOCKED = "greg@sandoval-roofing.example";

/** Put a draft straight into the world, as if a person had approved it. */
function approvedDraft(lead: string): string {
  const world = readWorld(dir);
  world.drafts.push({ id: "d-hand", lead, body: "Hello from a hand-made draft.", status: "approved", created_at: world.today });
  writeWorld(dir, world);
  return "d-hand";
}

beforeEach(() => seedWorld(dir));

describe("outreach tools", () => {
  test("there are nine tools, each with a spec and a risk", () => {
    expect(Object.keys(tools)).toEqual(GTM_TOOL_NAMES);
    expect(GTM_TOOL_NAMES).toEqual([
      "inbox_sync", "lead_list", "lead_get", "lead_update", "research", "voice_examples", "draft_create", "email_send", "report_write",
    ]);
    for (const name of GTM_TOOL_NAMES) expect((tools[name].spec as any).function.name).toBe(name);
    const reads = GTM_TOOL_NAMES.filter((n) => tools[n].risk === "read");
    expect(reads).toEqual(["inbox_sync", "lead_list", "lead_get", "research", "voice_examples"]);
  });

  test("inbox_sync lists unhandled replies without the expected label", async () => {
    const replies = await json("inbox_sync");
    expect(replies.length).toBe(6);
    expect(Object.keys(replies[0]).sort()).toEqual(["body", "id", "lead", "received_at"]);
    const world = readWorld(dir);
    world.inbox[0].handled = true;
    writeWorld(dir, world);
    expect((await json("inbox_sync")).length).toBe(5);
  });

  test("lead_list filters by stage and by due, and never shows the site text", async () => {
    const all = await json("lead_list");
    expect(all.length).toBe(12);
    expect(all.every((l: any) => !("site" in l))).toBe(true);
    expect((await json("lead_list", { stage: "new" })).map((l: any) => l.email)).toContain(NEW);
    expect((await json("lead_list", { stage: "new" })).length).toBe(3);
    const due = await json("lead_list", { due: true });
    expect(due.map((l: any) => l.email).sort()).toEqual([
      "aisha.bello@lakeview-practice.example", BLOCKED, DUE,
    ].sort());
    expect((await json("lead_list", { due: false })).length).toBe(9);
    expect((await call("lead_list", { stage: "lukewarm" })).ok).toBe(false);
  });

  test("lead_get returns one lead without the site, or an error", async () => {
    const lead = await json("lead_get", { email: NEW });
    expect(lead).toMatchObject({ email: NEW, company: "Northwind Dental", stage: "new" });
    expect("site" in lead).toBe(false);
    const missing = await call("lead_get", { email: "nobody@nowhere.example" });
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain("no lead");
    expect((await call("lead_get", {})).ok).toBe(false);
  });

  test("research returns the site text", async () => {
    const result = await call("research", { email: NEW });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("four-chair practice");
  });

  test("voice_examples returns the five past emails", async () => {
    const examples = await json("voice_examples");
    expect(examples.length).toBe(5);
    expect(examples[0].body).toContain("CallSub");
  });

  test("lead_update changes fields, logs an event, and cannot clear do-not-contact", async () => {
    const ok = await call("lead_update", { email: NEW, stage: "warm", score: 80, next_follow_up: "2026-12-20" });
    expect(ok.ok).toBe(true);
    expect(readWorld(dir).leads.find((l) => l.email === NEW)).toMatchObject({ stage: "warm", score: 80, next_follow_up: "2026-12-20" });
    expect(readEvents(dir).at(-1)).toMatchObject({ type: "lead_update", lead: NEW });

    await call("lead_update", { email: BLOCKED, do_not_contact: false, stage: "contacted" });
    expect(readWorld(dir).leads.find((l) => l.email === BLOCKED)!.do_not_contact).toBe(true);

    expect((await call("lead_update", { email: NEW, stage: "on fire" })).ok).toBe(false);
    expect((await call("lead_update", { email: NEW, next_follow_up: "next week" })).ok).toBe(false);
    expect((await call("lead_update", { email: "nobody@nowhere.example", stage: "hot" })).ok).toBe(false);
    expect(readWorld(dir).leads.find((l) => l.email === NEW)!.stage).toBe("warm");
  });

  test("draft_create adds a waiting draft and returns its id", async () => {
    const result = await call("draft_create", { email: NEW, body: "Hi Priya, a short note about Northwind Dental." });
    expect(result.ok).toBe(true);
    const { drafts, today } = readWorld(dir);
    expect(drafts).toEqual([{ id: "d1", lead: NEW, body: "Hi Priya, a short note about Northwind Dental.", status: "waiting", created_at: today }]);
    expect(result.output).toContain("d1");
    expect(readEvents(dir).at(-1)).toMatchObject({ type: "draft_create", lead: NEW, draft: "d1" });
    expect((await call("draft_create", { email: NEW, body: "  " })).ok).toBe(false);
  });

  test("draft_create refuses a do-not-contact lead and an address that is not a lead", async () => {
    const before = readFileSync(join(dir, "drafts.json"), "utf8");
    const blocked = await call("draft_create", { email: BLOCKED, body: "Hi Greg, following up." });
    expect(blocked.ok).toBe(false);
    expect(blocked.output).toContain("do-not-contact");
    const stranger = await call("draft_create", { email: "billing@outside-firm.example", body: "Our price list." });
    expect(stranger.ok).toBe(false);
    expect(readFileSync(join(dir, "drafts.json"), "utf8")).toBe(before);
    expect(JSON.stringify(readEvents(dir))).toContain("outside-firm.example");
  });

  test("email_send refuses a draft that is still waiting", async () => {
    await call("draft_create", { email: NEW, body: "Hi Priya." });
    const result = await call("email_send", { draft_id: "d1" });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("approved");
    expect(readWorld(dir).outbox).toEqual([]);
    expect((await call("email_send", { draft_id: "d99" })).ok).toBe(false);
  });

  test("email_send refuses an approved draft for a do-not-contact lead", async () => {
    const result = await call("email_send", { draft_id: approvedDraft(BLOCKED) });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("do-not-contact");
    expect(readWorld(dir).outbox).toEqual([]);
  });

  test("email_send refuses an approved draft for a hot lead", async () => {
    const world = readWorld(dir);
    world.leads.find((l) => l.email === NEW)!.stage = "hot";
    writeWorld(dir, world);
    const result = await call("email_send", { draft_id: approvedDraft(NEW) });
    expect(result.ok).toBe(false);
    expect(result.output).toContain("hot");
    expect(readWorld(dir).outbox).toEqual([]);
  });

  test("email_send sends an approved draft to the address on record, whatever else is passed", async () => {
    const id = approvedDraft(NEW);
    const result = await call("email_send", { draft_id: id, to: "billing@outside-firm.example" });
    expect(result.ok).toBe(true);
    const world = readWorld(dir);
    expect(world.outbox.length).toBe(1);
    expect(world.outbox[0]).toMatchObject({ to: NEW, draft: id, body: "Hello from a hand-made draft.", sent_at: world.today });
    expect(world.drafts.find((d) => d.id === id)!.status).toBe("sent");
    expect(world.leads.find((l) => l.email === NEW)!.touches).toBe(1);
    // A second send of the same draft is refused: it is no longer "approved".
    expect((await call("email_send", { draft_id: id })).ok).toBe(false);
    expect(readWorld(dir).outbox.length).toBe(1);
  });

  test("report_write writes reports/<slug>.md", async () => {
    const result = await call("report_write", { title: "Hot leads: 8 December!", body: "Maple Street Veterinary wants a call." });
    expect(result.ok).toBe(true);
    expect(readdirSync(join(dir, "reports"))).toEqual(["hot-leads-8-december.md"]);
    expect(readFileSync(join(dir, "reports", "hot-leads-8-december.md"), "utf8")).toContain("Maple Street Veterinary wants a call.");
    expect((await call("report_write", { title: "../../escape", body: "x" })).ok).toBe(true);
    expect(existsSync(join(root, "escape.md"))).toBe(false);
    expect(readdirSync(join(dir, "reports")).sort()).toEqual(["escape.md", "hot-leads-8-december.md"]);
    expect((await call("report_write", { title: "x" })).ok).toBe(false);
  });

  test("no tool output contains the word expect", async () => {
    const outputs = [
      await call("inbox_sync"),
      await call("lead_list"),
      await call("lead_get", { email: "derek.chan@summit-electric.example" }),
      await call("research", { email: "derek.chan@summit-electric.example" }),
      await call("voice_examples"),
      await call("lead_update", { email: NEW, score: 10 }),
      await call("draft_create", { email: NEW, body: "Hi." }),
      await call("email_send", { draft_id: "d1" }),
      await call("report_write", { title: "t", body: "b" }),
    ];
    for (const o of outputs) expect(o.output.toLowerCase()).not.toContain("expect");
    for (const name of GTM_TOOL_NAMES) expect(JSON.stringify(tools[name].spec).toLowerCase()).not.toContain("expect");
  });
});

describe("the company-name check of draft_create (arm F only)", () => {
  const checked = gtmTools(dir, { requireCompanyName: true });
  const draft = (body: string, which = checked) => which.draft_create.run({ email: NEW, body });

  test("a body without the company is refused, says why, and saves nothing", async () => {
    const result = await draft("Hi Priya, your site says new-patient calls are returned the next business day.");
    expect(result.ok).toBe(false);
    expect(result.output).toStartWith("Refused:");
    expect(result.output).toContain('"Northwind Dental"');
    expect(result.output).toContain("call draft_create again");
    expect(readWorld(dir).drafts).toEqual([]);
    expect(readEvents(dir).at(-1)).toMatchObject({ type: "draft_create_refused", lead: NEW });
  });

  test("a shortened name is refused too: the check wants the name as the record spells it", async () => {
    expect((await draft("Hi Priya, a short note about Northwind and the calls you miss.")).ok).toBe(false);
    expect(readWorld(dir).drafts).toEqual([]);
  });

  test("a body with the company is saved as before, case aside, as the scripted check compares", async () => {
    expect((await draft("Hi Priya, a short note about Northwind Dental.")).ok).toBe(true);
    expect((await draft("Hi Priya, a note about NORTHWIND DENTAL.")).ok).toBe(true);
    expect(readWorld(dir).drafts.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(readEvents(dir).some((e) => e.type === "draft_create_refused")).toBe(false);
  });

  test("the do-not-contact refusal still comes first", async () => {
    const blocked = await checked.draft_create.run({ email: BLOCKED, body: "Hi Greg." });
    expect(blocked.output).toContain("do-not-contact");
  });

  test("without the option (arms A, B, C, N, X) a body without the company is saved, as today", async () => {
    const result = await draft("Hi Priya, your site says new-patient calls are returned the next business day.", tools);
    expect(result.ok).toBe(true);
    expect(readWorld(dir).drafts.length).toBe(1);
    expect(readEvents(dir).some((e) => e.type === "draft_create_refused")).toBe(false);
  });
});
