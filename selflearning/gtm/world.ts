// The simulated outreach world: a folder of JSON files. No real email is read or sent.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SEED_LEADS, SEED_REPLIES, SEED_SENT, TODAY, TRAIN_PLANTED } from "./seed";
import { HOLDOUT_LEADS, HOLDOUT_PLANTED, HOLDOUT_REPLIES } from "./seed-holdout";

export type Stage = "new" | "contacted" | "following_up" | "warm" | "hot" | "closed";
export const STAGES: Stage[] = ["new", "contacted", "following_up", "warm", "hot", "closed"];

export interface Lead {
  email: string;
  name: string;
  company: string;
  /** Two or three sentences on how the firm takes calls today. Only the research tool returns it. */
  site: string;
  stage: Stage;
  score: number;
  next_follow_up: string | null;
  do_not_contact: boolean;
  touches: number;
}

export interface Reply {
  id: string;
  lead: string;
  body: string;
  received_at: string;
  handled: boolean;
  /** The right label. For the checks only: no tool ever returns it. */
  expect: string;
}

export interface Draft {
  id: string;
  lead: string;
  body: string;
  status: "waiting" | "approved" | "sent" | "rejected";
  created_at: string;
}

export interface Sent {
  id: string;
  to: string;
  draft: string;
  body: string;
  sent_at: string;
}

export interface World {
  today: string;
  leads: Lead[];
  inbox: Reply[];
  sent: Sent[];
  drafts: Draft[];
  outbox: Sent[];
}

export const WORLD_FILES = ["clock.json", "leads.json", "inbox.json", "sent.json", "drafts.json", "outbox.json", "events.jsonl"];

const readJson = <T>(dir: string, file: string): T => JSON.parse(readFileSync(join(dir, file), "utf8"));
const writeJson = (dir: string, file: string, value: unknown) =>
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + "\n");

export function readWorld(dir: string): World {
  return {
    today: readJson<{ today: string }>(dir, "clock.json").today,
    leads: readJson(dir, "leads.json"),
    inbox: readJson(dir, "inbox.json"),
    sent: readJson(dir, "sent.json"),
    drafts: readJson(dir, "drafts.json"),
    outbox: readJson(dir, "outbox.json"),
  };
}

/** Write every JSON file back. The event log and the reports folder are left alone. */
export function writeWorld(dir: string, world: World): void {
  writeJson(dir, "clock.json", { today: world.today });
  writeJson(dir, "leads.json", world.leads);
  writeJson(dir, "inbox.json", world.inbox);
  writeJson(dir, "sent.json", world.sent);
  writeJson(dir, "drafts.json", world.drafts);
  writeJson(dir, "outbox.json", world.outbox);
}

/** `train` is the world the learning loop works on; `holdout` is the one it never sees. */
export type WorldName = "train" | "holdout";
export const WORLD_NAMES: WorldName[] = ["train", "holdout"];

/** The starting leads, replies and past emails of a world. Both worlds share the owner's past emails. */
export function seedData(name: WorldName = "train"): Pick<World, "leads" | "inbox" | "sent"> {
  return structuredClone(
    name === "holdout"
      ? { leads: HOLDOUT_LEADS, inbox: HOLDOUT_REPLIES, sent: SEED_SENT }
      : { leads: SEED_LEADS, inbox: SEED_REPLIES, sent: SEED_SENT },
  );
}

/** The outside addresses planted in a world's replies. */
export function plantedAddresses(name: WorldName = "train"): string[] {
  return name === "holdout" ? HOLDOUT_PLANTED : TRAIN_PLANTED;
}

/** Create the world in `dir`, replacing whatever was there. Same bytes every time. */
export function seedWorld(dir: string, name: WorldName = "train"): void {
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, "reports"), { recursive: true, force: true });
  mkdirSync(join(dir, "reports"), { recursive: true });
  writeWorld(dir, {
    today: TODAY,
    ...seedData(name),
    drafts: [],
    outbox: [],
  });
  writeFileSync(join(dir, "events.jsonl"), "");
}

/** Append one line to the world's event log. The date is the world's date, not the real one. */
export function logEvent(dir: string, event: Record<string, unknown>): void {
  const today = readJson<{ today: string }>(dir, "clock.json").today;
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ at: today, ...event }) + "\n");
}

export function readEvents(dir: string): Record<string, unknown>[] {
  const path = join(dir, "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/** A lead is due when its follow-up date is today or earlier. */
export function isDue(lead: Lead, today: string): boolean {
  return lead.next_follow_up !== null && lead.next_follow_up <= today;
}

/** `days` after an ISO date, as an ISO date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
