// Settings: environment variables first, then ~/.ox/settings.json, then defaults.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Mode = "ask" | "auto" | "full-access";
export const MODES: Mode[] = ["ask", "auto", "full-access"];

/**
 * How the model is reached: an OpenAI-compatible endpoint, the `claude` command once per step,
 * or one `claude` process kept open for a whole turn.
 */
export type Engine = "http" | "claude" | "claude-session";
export const ENGINES: Engine[] = ["http", "claude", "claude-session"];

export const DEFAULT_BASE_URL = "https://ai-gateway.vercel.sh/v1";
export const DEFAULT_MODEL = "deepseek/deepseek-v4-flash";

export interface Config {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Where the key came from. The key itself is never printed. */
  keySource: string;
  mode: Mode;
  /** Absent means "http". */
  engine?: Engine;
}

export function oxDir(env: Record<string, string | undefined> = process.env): string {
  return env.OX_HOME || join(homedir(), ".ox");
}

export function parseMode(value: string | undefined): Mode | undefined {
  return MODES.find((m) => m === value);
}

export function parseEngine(value: string | undefined): Engine | undefined {
  return ENGINES.find((e) => e === value);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  let file: Record<string, unknown> = {};
  try {
    file = JSON.parse(readFileSync(join(oxDir(env), "settings.json"), "utf8"));
  } catch {
    // No settings file, or it is not valid JSON: fall back to env and defaults.
  }
  const fromEnv = (name: string) => (env[name]?.trim() ? env[name]!.trim() : undefined);
  const fromFile = (key: string) => (typeof file[key] === "string" ? (file[key] as string) : undefined);

  let apiKey: string | undefined;
  let keySource = "none";
  for (const name of ["OX_API_KEY", "AI_GATEWAY_API_KEY", "OPENAI_API_KEY"]) {
    const value = fromEnv(name);
    if (value) {
      apiKey = value;
      keySource = `env ${name}`;
      break;
    }
  }
  if (!apiKey && fromFile("api_key")) {
    apiKey = fromFile("api_key");
    keySource = "settings.json";
  }

  return {
    baseUrl: (fromEnv("OX_BASE_URL") ?? fromFile("base_url") ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
    model: fromEnv("OX_MODEL") ?? fromFile("model") ?? DEFAULT_MODEL,
    apiKey,
    keySource,
    mode: parseMode(fromEnv("OX_MODE") ?? fromFile("mode")) ?? "auto",
    engine: parseEngine(fromEnv("OX_ENGINE") ?? fromFile("engine")) ?? "http",
  };
}
