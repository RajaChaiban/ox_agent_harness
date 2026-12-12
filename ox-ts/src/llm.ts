// Streaming client for any OpenAI-compatible /chat/completions endpoint.
import type { Config } from "./config";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface Usage {
  /** Tokens sent to the model, including cached ones. */
  input: number;
  output: number;
  /** Part of `input` the provider served from its prompt cache. */
  cached: number;
}

export interface Reply {
  text: string;
  calls: ToolCall[];
  usage: Usage;
  /** Time the provider spent on the request, when the engine reports it. */
  apiMs?: number;
  /** From sending the request to the first streamed text, when the engine measures it. */
  ttftMs?: number;
  /** Time to start a model process for this request; absent when none was started. */
  startMs?: number;
}

/** An engine: anything that can take the conversation and the tool list and give one reply. */
export type ChatFn = (
  cfg: Config,
  messages: unknown[],
  tools: unknown,
  onText?: (text: string) => void,
) => Promise<Reply>;

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cached: 0 });

export function addUsage(total: Usage, part: Usage): void {
  total.input += part.input;
  total.output += part.output;
  total.cached += part.cached;
}

/** Accumulates one streamed reply from server-sent-event lines. */
export class StreamParser {
  text = "";
  calls: ToolCall[] = [];
  usage: Usage = zeroUsage();
  done = false;

  /** Feed one line of the response body. Returns any new visible text. */
  feed(line: string): string | null {
    if (!line.startsWith("data:")) return null;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      this.done = true;
      return null;
    }
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      return null;
    }
    if (chunk.error) throw new Error(`provider error: ${JSON.stringify(chunk.error)}`);

    if (chunk.usage) {
      const u = chunk.usage;
      this.usage = {
        input: u.prompt_tokens ?? 0,
        output: u.completion_tokens ?? 0,
        // OpenAI-style field first, then the DeepSeek-style one.
        cached: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0,
      };
    }

    const delta = chunk.choices?.[0]?.delta;
    if (!delta) return null;
    for (const part of delta.tool_calls ?? []) {
      const index = part.index ?? 0;
      while (this.calls.length <= index) this.calls.push({ id: "", name: "", arguments: "" });
      const slot = this.calls[index];
      if (part.id) slot.id = part.id;
      if (part.function?.name) slot.name += part.function.name;
      if (part.function?.arguments) slot.arguments += part.function.arguments;
    }
    if (typeof delta.content === "string" && delta.content) {
      this.text += delta.content;
      return delta.content;
    }
    return null;
  }
}

/** Send the conversation and stream the reply. `onText` receives text as it arrives. */
export async function chat(
  cfg: Config,
  messages: unknown[],
  tools: unknown,
  onText: (text: string) => void = () => {},
): Promise<Reply> {
  const url = `${cfg.baseUrl}/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        messages,
        tools,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch (err) {
    throw new Error(`request to ${url} failed: ${(err as Error).message}`);
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 600);
    throw new Error(`HTTP ${response.status} from ${url}: ${detail}`);
  }
  if (!response.body) throw new Error(`empty response from ${url}`);

  const parser = new StreamParser();
  const decoder = new TextDecoder();
  let pending = "";
  const feedLine = (line: string) => {
    const text = parser.feed(line.replace(/\r$/, ""));
    if (text) onText(text);
  };
  for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      feedLine(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
    if (parser.done) break;
  }
  if (pending) feedLine(pending);

  parser.calls.forEach((call, i) => {
    if (!call.id) call.id = `call_${i}`;
  });
  return { text: parser.text, calls: parser.calls, usage: parser.usage };
}
