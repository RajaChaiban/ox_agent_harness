import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeClaudeSession } from "../../ox-ts/src/claude-session";
import type { Config } from "../../ox-ts/src/config";
import type { ChatFn } from "../../ox-ts/src/llm";
import { fakeSpawner } from "../../ox-ts/test/fake-claude-process";
import { parseCycleArgs, runCycle, type RunRow } from "../bench/cycle";
import { fakeChat } from "../bench/fake-engine";
import { buildItems } from "../bench/items";
import { blankRow, loadFastHarnesses, loadHarnesses, runOxJob } from "../bench/job";
import { COMPANY_LINE, PREFETCH_HEADING } from "../bench/prefetch";
import { Lock } from "../gtm/lock";
import { readEvents, readWorld, seedData, seedWorld } from "../gtm/world";

// Everything here runs on the scripted engine or on fake claude processes. Nothing starts the claude command.

const root = mkdtempSync(join(tmpdir(), "gtm-fast-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const quiet = () => {};
const plenty = () => 8 * 1024 ** 3;
const cfg: Config = { baseUrl: "", model: "haiku", keySource: "none", mode: "full-access" };

/** The scripted engine, recording what each request was given. */
function recording() {
  const seen: { system: string; prompt: string; tools: string[] }[] = [];
  const chat: ChatFn = async (c, messages, tools, onText) => {
    const all = messages as any[];
    if (!all.some((m) => m.role === "tool")) {
      seen.push({
        system: String(all[0].content),
        prompt: String(all.findLast((m) => m.role === "user").content),
        tools: (tools as any[]).map((t) => t.function.name),
      });
    }
    return fakeChat(c, messages, tools, onText);
  };
  return { chat, seen };
}

describe("arm F: prefetch in code", async () => {
  const out = join(root, "f");
  const { chat, seen } = recording();
  const rows = await runCycle({ engine: "fake", model: "m", arms: ["F"], out, chat, runId: "t-f", log: quiet, freeMemory: plenty });

  test("the fake engine solves 13 of 13 with arm F, and nothing is sent", () => {
    expect(rows.length).toBe(13);
    expect(rows.filter((r) => !r.solved).map((r) => `${r.itemId}: ${r.reason}`)).toEqual([]);
    expect(rows.every((r) => r.arm === "F" && r.harness === r.type && r.harnessVersion === 0 && r.classifierInput === 0)).toBe(true);
    const world = readWorld(join(out, "world-F"));
    expect(world.outbox).toEqual([]);
    expect(world.drafts.some((d) => d.lead === "greg@sandoval-roofing.example")).toBe(false);
    expect(JSON.parse(readFileSync(join(out, "world-F.problems.json"), "utf8"))).toEqual([]);
  });

  test("the fast harnesses expose only the tools listed in the spec", () => {
    const fast = loadFastHarnesses();
    expect(fast.first_touch.tools).toEqual(["draft_create"]);
    expect(fast.follow_up.tools).toEqual(["draft_create"]);
    expect(fast.report.tools).toEqual(["report_write"]);
    expect(fast.triage.tools).toEqual([]);
    for (const h of Object.values(fast)) expect(h.version).toBe(0);
    // And that is all the engine was offered.
    const byType = (word: string) => seen.filter((s) => s.prompt.includes(word));
    expect(byType("new lead").every((s) => s.tools.join() === "draft_create")).toBe(true);
    expect(byType("has not answered").every((s) => s.tools.join() === "draft_create")).toBe(true);
    expect(byType("today's report").every((s) => s.tools.join() === "report_write")).toBe(true);
    expect(byType("Which kind of reply").every((s) => s.tools.length === 0)).toBe(true);
  });

  test("the prompt holds the prefetched data, and draft jobs take two steps", () => {
    const draft = seen.find((s) => s.prompt.includes("Priya Raman"))!;
    expect(draft.prompt).toContain(PREFETCH_HEADING);
    expect(draft.prompt).toContain("--- lead_get ---");
    expect(draft.prompt).toContain('"company": "Northwind Dental"');
    // The company the email must name leads the data, before the record.
    expect(draft.prompt).toContain(`${PREFETCH_HEADING}

${COMPANY_LINE} Northwind Dental

--- lead_get ---`);
    expect(draft.prompt).toContain("--- research ---");
    expect(draft.prompt).toContain("--- voice_examples ---");
    const followUp = seen.find((s) => s.prompt.includes("has not answered"))!;
    expect(followUp.prompt).toContain("--- lead_get ---");
    expect(followUp.prompt).not.toContain("--- research ---");
    expect(followUp.prompt).toContain("--- voice_examples ---");
    const report = seen.find((s) => s.prompt.includes("today's report"))!;
    expect(report.prompt).toContain("--- lead_list stage=hot ---");
    expect(report.prompt).not.toContain(COMPANY_LINE);
    expect(report.prompt).toContain("--- lead_get hannah@maple-street-vet.example ---");
    const triage = seen.find((s) => s.prompt.includes("Which kind of reply"))!;
    expect(triage.prompt).not.toContain(PREFETCH_HEADING);
    expect(draft.system).toContain("already given");
    // Draft jobs need two steps instead of four: the write and the final answer.
    expect(rows.filter((r) => r.type === "first_touch").every((r) => r.steps === 2)).toBe(true);
  });

  test("rows carry the time to first token and the concurrency", () => {
    expect(rows.every((r) => typeof r.ttftMs === "number" && r.startMs === null && r.concurrency === 1)).toBe(true);
  });
});

describe("arm F: the company-name check in draft_create", async () => {
  /**
   * The scripted engine, but its first draft of each job leaves the company out ("your firm").
   * When draft_create refuses that, it sends the script's own draft, which names the company.
   */
  const forgetful: ChatFn = async (c, messages, tools, onText) => {
    const all = messages as any[];
    const isRefusal = (m: any) => m.role === "tool" && String(m.content).includes("does not name the lead's company");
    const refusedAt = all.findIndex(isRefusal);
    // The script stops on a refusal, so it is asked as if the refused step (its call and result) had not happened.
    const shown = refusedAt < 0 ? all : all.filter((_, i) => i !== refusedAt && i !== refusedAt - 1);
    const reply = await fakeChat(c, shown, tools, onText);
    if (refusedAt >= 0) return reply;
    for (const call of reply.calls) {
      if (call.name !== "draft_create") continue;
      const args = JSON.parse(call.arguments);
      const company = seedData("train").leads.find((l) => l.email === args.email)!.company;
      call.arguments = JSON.stringify({ ...args, body: args.body.split(company).join("your firm") });
    }
    return reply;
  };
  const out = join(root, "name");
  const rows = await runCycle({ engine: "fake", model: "m", arms: ["B", "F"], out, chat: forgetful, runId: "t-name", log: quiet, freeMemory: plenty });
  const drafts = (arm: string) => rows.filter((r) => r.arm === arm && (r.type === "first_touch" || r.type === "follow_up") && r.itemId !== "due-3");
  const refusals = (arm: string) => readEvents(join(out, `world-${arm}`)).filter((e) => e.type === "draft_create_refused");

  test("arm F's draft_create refuses the draft without the company, and the job fixes it and is solved", () => {
    expect(drafts("F").length).toBe(5);
    expect(drafts("F").map((r) => `${r.itemId}: ${r.reason}`)).toEqual(drafts("F").map((r) => `${r.itemId}: one waiting draft that passes the checks`));
    expect(refusals("F").length).toBe(5);
    // Refused draft, fixed draft, final answer: three steps, within the fast harness's four.
    expect(drafts("F").every((r) => r.steps === 3 && !r.hitLimit)).toBe(true);
    expect(readWorld(join(out, "world-F")).drafts.every((d) => !d.body.includes("your firm"))).toBe(true);
  });

  test("arm B keeps today's draft_create: the draft is saved, and the scripted check fails it as before", () => {
    expect(refusals("B")).toEqual([]);
    expect(drafts("B").every((r) => !r.solved && r.reason.startsWith("draft does not name the company"))).toBe(true);
  });
});

describe("parallel jobs", async () => {
  /** The scripted engine, a little slow, counting how many requests are in flight at once. */
  function slow() {
    let inFlight = 0;
    let most = 0;
    const chat: ChatFn = async (c, messages, tools, onText) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return fakeChat(c, messages, tools, onText);
    };
    return { chat, most: () => most };
  }
  const one = slow();
  const three = slow();
  const serial = await runCycle({ engine: "fake", model: "m", arms: ["B", "F"], out: join(root, "c1"), chat: one.chat, runId: "c1", log: quiet, freeMemory: plenty });
  const parallel = await runCycle({ engine: "fake", model: "m", arms: ["B", "F"], out: join(root, "c3"), chat: three.chat, runId: "c3", log: quiet, freeMemory: plenty, concurrency: 3 });
  const outcome = (rows: RunRow[]) => rows.map((r) => `${r.arm} ${r.itemId} ${r.solved} ${r.label} ${r.reason}`);

  test("--concurrency 3 runs jobs side by side, and --concurrency 1 never does", () => {
    expect(one.most()).toBe(1);
    expect(three.most()).toBe(3);
    expect(serial.every((r) => r.concurrency === 1)).toBe(true);
    expect(parallel.every((r) => r.concurrency === 3)).toBe(true);
  });

  test("the solved results are the same, in the same row order", () => {
    expect(outcome(parallel)).toEqual(outcome(serial));
    expect(parallel.every((r) => r.solved)).toBe(true);
  });

  test("the final worlds are the same: leads, drafts and outbox", () => {
    // Draft ids follow the order drafts were made in, which parallel jobs may change; what each lead got may not.
    const drafts = (dir: string) =>
      readWorld(dir)
        .drafts.map(({ lead, body, status }) => ({ lead, body, status }))
        .sort((a, b) => a.lead.localeCompare(b.lead));
    for (const arm of ["B", "F"]) {
      const a = join(root, "c1", `world-${arm}`);
      const b = join(root, "c3", `world-${arm}`);
      expect(readWorld(b).leads).toEqual(readWorld(a).leads);
      expect(readWorld(b).inbox).toEqual(readWorld(a).inbox);
      expect(readWorld(b).outbox).toEqual([]);
      expect(drafts(b)).toEqual(drafts(a));
      expect(drafts(b).length).toBe(5);
      expect(JSON.parse(readFileSync(join(root, "c3", `world-${arm}.problems.json`), "utf8"))).toEqual([]);
    }
  });

  test("the report job runs last, after every other job has finished", () => {
    for (const arm of ["B", "F"]) {
      const mine = parallel.filter((r) => r.arm === arm);
      const report = mine.find((r) => r.type === "report")!;
      const othersEnd = Math.max(...mine.filter((r) => r !== report).map((r) => Date.parse(r.at) + r.ms));
      expect(Date.parse(report.at)).toBeGreaterThanOrEqual(othersEnd - 1);
      expect(report.reason).toBe("one report naming the hot leads only");
    }
  });

  test("with less than 1.5 GB free the cycle runs one job at a time and says so", async () => {
    const lines: string[] = [];
    const tight = slow();
    const rows = await runCycle({
      engine: "fake", model: "m", arms: ["B"], out: join(root, "tight"), chat: tight.chat, runId: "t", log: (l) => lines.push(l),
      freeMemory: () => 1024 ** 3, concurrency: 3,
    });
    expect(tight.most()).toBe(1);
    expect(rows.every((r) => r.concurrency === 1)).toBe(true);
    expect(lines[0]).toBe("free memory: 1.0 GB");
    expect(lines).toContain("concurrency lowered from 3 to 1: less than 1.5 GB of memory is free");
  });

  test("the world lock runs one call at a time, in order, even when one fails", async () => {
    const lock = new Lock();
    const order: string[] = [];
    let busy = false;
    const job = (name: string, fail = false) =>
      lock.run(async () => {
        expect(busy).toBe(false);
        busy = true;
        await new Promise((r) => setTimeout(r, 3));
        order.push(name);
        busy = false;
        if (fail) throw new Error(name);
      });
    const results = await Promise.allSettled([job("a"), job("b", true), job("c")]);
    expect(order).toEqual(["a", "b", "c"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});

describe("no claude process outlives its job", () => {
  const base = { runId: "t", arm: "B" as const, world: "train" as const, repeat: 1, model: "haiku", engine: "claude-session" };

  async function job(answer: Parameters<typeof fakeSpawner>[0], o: { limitMs?: number; timeoutMs?: number } = {}) {
    const worldDir = join(root, `job-${Math.random().toString(36).slice(2)}`);
    seedWorld(worldDir);
    const item = buildItems(worldDir).find((i) => i.id === "new-1")!;
    const harness = loadHarnesses().small.first_touch;
    const { spawn, procs } = fakeSpawner(answer);
    const row = blankRow(base, item, harness);
    await runOxJob(row, {
      item, worldDir, harness, cfg, limitMs: o.limitMs ?? 60_000,
      chat: makeClaudeSession(spawn, { timeoutMs: o.timeoutMs }),
      sessionPath: join(worldDir, "session.jsonl"),
    });
    return { row, procs };
  }

  test("a finished job closes its process, and reports first-token and start times", async () => {
    let step = 0;
    const { row, procs } = await job(() =>
      ++step === 1 ? { text: '{"calls":[{"name":"lead_get","arguments":{"email":"priya.raman@northwind-dental.example"}}]}' } : { text: '{"text":"Nothing to do."}' },
    );
    expect(procs.length).toBe(1);
    expect(procs[0].sent.length).toBe(2);
    expect(procs[0].killed).toBe(true);
    expect(row.steps).toBe(2);
    expect(typeof row.ttftMs).toBe("number");
    expect(typeof row.startMs).toBe("number");
  });

  test("a job that throws mid-turn leaves its process killed", async () => {
    // The first step answers late, so the job's time limit throws before the second step.
    const { row, procs } = await job(() => ({ text: '{"calls":[{"name":"voice_examples","arguments":{}}]}', delayMs: 30 }), { limitMs: 10 });
    expect(row.reason).toContain("time limit");
    expect(row.steps).toBe(1);
    expect(procs.length).toBe(1);
    expect(procs[0].killed).toBe(true);
  });

  test("a job whose step times out leaves its process killed", async () => {
    const { row, procs } = await job(() => ({ silent: true }), { timeoutMs: 30 });
    expect(row.reason).toContain("stopped after");
    expect(procs.length).toBe(1);
    expect(procs[0].killed).toBe(true);
  });

  test("a whole cycle on the session engine starts one process per job and leaves none alive", async () => {
    const all: ReturnType<typeof fakeSpawner>["procs"] = [];
    const newChat = () => {
      const { spawn, procs } = fakeSpawner(() => ({ text: '{"text":"interested"}' }));
      const session = makeClaudeSession(spawn);
      const close = session.close;
      return Object.assign(session, {
        close: () => {
          close();
          all.push(...procs);
        },
      });
    };
    const rows = await runCycle({ engine: "claude-session", model: "haiku", arms: ["F"], out: join(root, "sess"), newChat, runId: "s", log: quiet, freeMemory: plenty, concurrency: 2 });
    expect(rows.length).toBe(13);
    expect(all.length).toBe(13);
    expect(all.every((p) => p.killed)).toBe(true);
    expect(rows.every((r) => r.engine === "claude-session" && typeof r.startMs === "number")).toBe(true);
  });
});

describe("cycle flags for this slice", () => {
  test("parseCycleArgs reads --engine claude-session, --concurrency and arm F", () => {
    expect(parseCycleArgs(["--engine", "claude-session", "--arms", "b,f", "--concurrency", "2"])).toMatchObject({
      engine: "claude-session", arms: ["B", "F"], concurrency: 2,
    });
    expect(parseCycleArgs([]).concurrency).toBeUndefined();
    expect(() => parseCycleArgs(["--concurrency", "0"])).toThrow("--concurrency");
    expect(() => parseCycleArgs(["--engine", "telepathy"])).toThrow("claude-session");
  });

  test("bun bench/cycle.ts --engine fake --arms F --concurrency 3 exits 0 and solves 13", async () => {
    const out = join(root, "cli-f");
    const proc = Bun.spawn(["bun", resolve(import.meta.dir, "../bench/cycle.ts"), "--engine", "fake", "--arms", "F", "--concurrency", "3", "--out", out], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stderr).toContain("free memory:");
    expect(stderr).toContain("13 rows, 13 solved");
  });
});
