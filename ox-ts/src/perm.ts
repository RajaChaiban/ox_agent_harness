// Permission rules: which tool calls run on their own and which need approval.
import type { Mode } from "./config";
import type { Risk } from "./tools";

/** Commands that count as routine development work in `auto` mode. */
const ROUTINE = [
  "git status", "git diff", "git log", "git show", "git branch",
  "ls", "dir", "pwd", "cat", "type", "echo", "rg", "grep",
  "Get-ChildItem", "Get-Content",
  "bun test", "bun run test", "bun run build", "bun run lint",
  "npm test", "npm run test", "npm run build", "npm run lint", "pnpm test",
  "cargo build", "cargo check", "cargo test", "cargo clippy", "cargo fmt",
  "pytest", "python -m pytest", "go test", "go build", "go vet",
];

/** Characters that let one command hide another (chaining, pipes, redirects, substitution). */
const CHAINING = [";", "&", "|", ">", "<", "`", "$(", "\n"];

export function isRoutine(command: string): boolean {
  const cmd = command.trim();
  if (!cmd || CHAINING.some((c) => cmd.includes(c))) return false;
  return ROUTINE.some((p) => cmd === p || cmd.startsWith(`${p} `));
}

/** Returns null when the call may run, or a description of what needs approval. */
export function needsApproval(mode: Mode, risk: Risk): string | null {
  if (risk.kind === "read" || risk.kind === "unknown") return null; // unknown fails in the tool itself
  if (mode === "full-access") return null;
  if (mode === "auto") {
    if (risk.kind === "write-inside") return null;
    if (risk.kind === "shell" && isRoutine(risk.command)) return null;
  }
  switch (risk.kind) {
    case "write-inside":
      return "write a file in this project";
    case "write-outside":
      return "write a file OUTSIDE this project";
    case "shell":
      return `run: ${risk.command}`;
  }
}
