#!/usr/bin/env bun
// A minimal MCP server over standard input and output, exposing the nine outreach tools for one world folder.
//   bun gtm/mcp-server.ts <worldDir>
// Messages are JSON-RPC 2.0, one per line. The rules about drafting and sending live in tools.ts and apply here too.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GTM_TOOL_NAMES, gtmTools } from "./tools";

export const SERVER_NAME = "outreach";
const DEFAULT_PROTOCOL = "2025-06-18";

type Json = Record<string, any>;

/** Answer one request. Returns undefined for a notification, which gets no answer. */
export async function handle(message: Json, tools: ReturnType<typeof gtmTools>): Promise<Json | undefined> {
  const { id, method, params } = message;
  if (id === undefined || id === null) return undefined;
  const result = (value: Json) => ({ jsonrpc: "2.0", id, result: value });

  switch (method) {
    case "initialize":
      return result({
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: "0.1.0" },
      });
    case "ping":
      return result({});
    case "tools/list":
      return result({
        tools: GTM_TOOL_NAMES.map((name) => {
          const fn = (tools[name].spec as Json).function;
          return { name, description: fn.description, inputSchema: fn.parameters };
        }),
      });
    case "tools/call": {
      const tool = tools[String(params?.name)];
      if (!tool) return result({ content: [{ type: "text", text: `unknown tool '${params?.name}'` }], isError: true });
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      // A refusal is a normal result the model can read, marked as an error; it is not a protocol failure.
      const outcome = await tool.run(args);
      return result({ content: [{ type: "text", text: outcome.output }], isError: !outcome.ok });
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  }
}

async function serve(worldDir: string): Promise<void> {
  const tools = gtmTools(worldDir);
  const write = (message: Json) => process.stdout.write(JSON.stringify(message) + "\n");
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of Bun.stdin.stream()) {
    pending += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (!line) continue;
      let message: Json;
      try {
        message = JSON.parse(line);
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        continue;
      }
      // One at a time, in order: the tools read and write the same files.
      const answer = await handle(message, tools);
      if (answer) write(answer);
    }
  }
}

if (import.meta.main) {
  const worldDir = process.argv[2];
  if (!worldDir || !existsSync(join(worldDir, "leads.json"))) {
    process.stderr.write("usage: bun gtm/mcp-server.ts <worldDir>   (a folder made by seedWorld)\n");
    process.exit(2);
  }
  await serve(worldDir);
}
