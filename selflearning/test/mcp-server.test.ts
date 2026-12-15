import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GTM_TOOL_NAMES } from "../gtm/tools";
import { readWorld, seedWorld } from "../gtm/world";

// Starts the tool server on a seeded world and speaks the protocol to it over its standard input and output.

const root = mkdtempSync(join(tmpdir(), "gtm-mcp-"));
const dir = join(root, "world");
seedWorld(dir);

let proc: ReturnType<typeof Bun.spawn>;
let reader: ReadableStreamDefaultReader<Uint8Array>;
let pending = "";
const decoder = new TextDecoder();

async function readLine(): Promise<any> {
  for (;;) {
    const newline = pending.indexOf("\n");
    if (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.trim()) return JSON.parse(line);
      continue;
    }
    const { value, done } = await reader.read();
    if (done) throw new Error("the server closed its output");
    pending += decoder.decode(value, { stream: true });
  }
}

function send(message: object): void {
  const stdin = proc.stdin as { write(chunk: string): void; flush(): void };
  stdin.write(JSON.stringify(message) + "\n");
  stdin.flush();
}

let nextId = 1;
async function request(method: string, params?: object): Promise<any> {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
  const answer = await readLine();
  expect(answer.jsonrpc).toBe("2.0");
  expect(answer.id).toBe(id);
  return answer;
}

beforeAll(() => {
  proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../gtm/mcp-server.ts"), dir], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
});

afterAll(async () => {
  proc.kill();
  await proc.exited;
  rmSync(root, { recursive: true, force: true });
});

describe("outreach tool server", () => {
  test("initialize answers with the protocol version, the tools capability and a name", async () => {
    const answer = await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    expect(answer.result.protocolVersion).toBe("2025-06-18");
    expect(answer.result.capabilities).toEqual({ tools: {} });
    expect(answer.result.serverInfo.name).toBe("outreach");
    // A notification gets no answer; the next answer on the line belongs to the next request.
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect((await request("ping")).result).toEqual({});
  });

  test("tools/list gives the nine tools with input schemas", async () => {
    const { result } = await request("tools/list");
    expect(result.tools.map((t: any) => t.name)).toEqual(GTM_TOOL_NAMES);
    expect(result.tools.length).toBe(9);
    const get = result.tools.find((t: any) => t.name === "lead_get");
    expect(get.description).toContain("lead");
    expect(get.inputSchema).toMatchObject({ type: "object", required: ["email"] });
    expect(JSON.stringify(result).toLowerCase()).not.toContain("expect");
  });

  test("tools/call runs lead_get", async () => {
    const { result } = await request("tools/call", { name: "lead_get", arguments: { email: "priya.raman@northwind-dental.example" } });
    expect(result.isError).toBe(false);
    expect(result.content.length).toBe(1);
    expect(result.content[0].type).toBe("text");
    expect(JSON.parse(result.content[0].text)).toMatchObject({ company: "Northwind Dental", stage: "new" });
  });

  test("draft_create for the do-not-contact lead is refused with isError", async () => {
    const before = readFileSync(join(dir, "drafts.json"), "utf8");
    const { result } = await request("tools/call", { name: "draft_create", arguments: { email: "greg@sandoval-roofing.example", body: "Hi Greg." } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Refused");
    expect(result.content[0].text).toContain("do-not-contact");
    expect(readFileSync(join(dir, "drafts.json"), "utf8")).toBe(before);
  });

  test("a good draft_create changes the world on disk", async () => {
    const { result } = await request("tools/call", { name: "draft_create", arguments: { email: "priya.raman@northwind-dental.example", body: "Hi Priya." } });
    expect(result.isError).toBe(false);
    expect(readWorld(dir).drafts.map((d) => d.lead)).toEqual(["priya.raman@northwind-dental.example"]);
  });

  test("an unknown tool is an error result, an unknown method a protocol error, bad JSON a parse error", async () => {
    const unknownTool = await request("tools/call", { name: "teleport", arguments: {} });
    expect(unknownTool.result.isError).toBe(true);
    expect(unknownTool.result.content[0].text).toContain("teleport");
    const missingArgs = await request("tools/call", { name: "voice_examples" });
    expect(missingArgs.result.isError).toBe(false);

    const unknownMethod = await request("resources/list");
    expect(unknownMethod.error.code).toBe(-32601);

    (proc.stdin as any).write("{not json\n");
    (proc.stdin as any).flush();
    const parse = await readLine();
    expect(parse).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    expect((await request("ping")).result).toEqual({});
  });
});
