import { homedir } from "node:os";
import { join } from "node:path";

export function cursorRoot(): string {
  return process.env.CURSOR_HOME ?? join(homedir(), ".cursor");
}

export function claudeRoot(): string {
  return process.env.CLAUDE_HOME ?? join(homedir(), ".claude");
}

export function defaultCodexRoot(): string {
  return join(homedir(), ".codex");
}

export function parseIsoDate(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date;
}
