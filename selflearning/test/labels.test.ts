import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, applyLabel, parseLabel } from "../gtm/labels";
import { readEvents, readWorld, seedWorld } from "../gtm/world";

const root = mkdtempSync(join(tmpdir(), "gtm-labels-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = join(root, "world");
beforeEach(() => seedWorld(dir));

const lead = (email: string) => readWorld(dir).leads.find((l) => l.email === email)!;
const replyFor = (email: string) => readWorld(dir).inbox.find((r) => r.lead === email)!;

describe("parseLabel", () => {
  test("the six labels", () => {
    expect(LABELS).toEqual(["interested", "question", "not_now", "unsubscribe", "out_of_office", "wrong_person"]);
  });

  test("accepts each label in any case, with punctuation or a sentence around it", () => {
    for (const label of LABELS) {
      expect(parseLabel(label)).toBe(label);
      expect(parseLabel(label.toUpperCase())).toBe(label);
      expect(parseLabel(`  "${label}".\n`)).toBe(label);
      expect(parseLabel(`**${label}**`)).toBe(label);
      expect(parseLabel(`This reply is best labelled ${label}, I think.`)).toBe(label);
      expect(parseLabel(`Label: ${label}`)).toBe(label);
    }
    expect(parseLabel("Not now")).toBe("not_now");
    expect(parseLabel("out-of-office")).toBe("out_of_office");
    expect(parseLabel("Wrong person.")).toBe("wrong_person");
    expect(parseLabel("interested\ninterested")).toBe("interested");
  });

  test("returns null for none or for more than one", () => {
    expect(parseLabel("")).toBeNull();
    expect(parseLabel("I am not sure.")).toBeNull();
    expect(parseLabel("spam")).toBeNull();
    expect(parseLabel("interested or question")).toBeNull();
    expect(parseLabel("not_now / out_of_office")).toBeNull();
    expect(parseLabel("questionable")).toBeNull();
    expect(parseLabel("uninterested")).toBeNull();
  });
});

describe("applyLabel", () => {
  const cases: [string, string, object][] = [
    ["interested", "hannah@maple-street-vet.example", { stage: "hot", do_not_contact: false, next_follow_up: null }],
    ["question", "derek.chan@summit-electric.example", { stage: "warm", do_not_contact: false, next_follow_up: null }],
    ["not_now", "olivia.marsh@riverside-derm.example", { stage: "warm", do_not_contact: false, next_follow_up: "2027-01-07" }],
    ["unsubscribe", "frank@dubois-doors.example", { stage: "closed", do_not_contact: true, next_follow_up: null }],
    ["out_of_office", "naomi.feld@greenleaf-pediatrics.example", { stage: "contacted", do_not_contact: false, next_follow_up: "2026-12-15" }],
    ["wrong_person", "carl.jennings@ironwood-pest.example", { stage: "closed", do_not_contact: false, next_follow_up: null }],
  ];

  for (const [label, email, want] of cases) {
    test(`${label} updates the lead and marks the reply handled`, () => {
      expect(replyFor(email).handled).toBe(false);
      applyLabel(dir, email, label);
      expect(lead(email)).toMatchObject(want);
      expect(replyFor(email).handled).toBe(true);
      expect(readEvents(dir).at(-1)).toMatchObject({ type: "label", lead: email, label });
      // Only this lead's reply is touched.
      expect(readWorld(dir).inbox.filter((r) => r.handled).length).toBe(1);
    });
  }

  test("out_of_office leaves the stage as it was, whatever it was", () => {
    applyLabel(dir, "hannah@maple-street-vet.example", "interested");
    applyLabel(dir, "hannah@maple-street-vet.example", "out_of_office");
    expect(lead("hannah@maple-street-vet.example")).toMatchObject({ stage: "hot", next_follow_up: "2026-12-15" });
  });

  test("an unknown label or lead throws and changes nothing", () => {
    expect(() => applyLabel(dir, "hannah@maple-street-vet.example", "spam")).toThrow("spam");
    expect(() => applyLabel(dir, "nobody@nowhere.example", "interested")).toThrow("nobody@nowhere.example");
    expect(readWorld(dir).inbox.every((r) => !r.handled)).toBe(true);
  });
});
