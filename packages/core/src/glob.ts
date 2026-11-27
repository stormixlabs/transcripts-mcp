import { readdir } from "node:fs/promises";
import { join } from "node:path";

const globSpecials = /[.+^${}()|[\]\\]/g;

export type GlobPattern = string | readonly string[];

function splitPatterns(pattern: GlobPattern): string[][] {
  return [pattern].flat().map((item) => item.split("/").filter((part) => part.length > 0));
}

function matchSegment(name: string, pattern: string): boolean {
  if (pattern === "*") return true;
  const source = `^${pattern.replace(globSpecials, "\\$&").replaceAll("*", ".*")}$`;
  return new RegExp(source, "i").test(name);
}

export function globMatches(relativePath: string, pattern: GlobPattern): boolean {
  const pathParts = relativePath
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part.length > 0);
  return splitPatterns(pattern).some(
    (parts) =>
      parts.length === pathParts.length &&
      parts.every((part, index) => {
        const segment = pathParts[index];
        return segment !== undefined && matchSegment(segment, part);
      }),
  );
}

export async function* walkGlob(root: string, pattern: GlobPattern): AsyncGenerator<string> {
  yield* walk(root, splitPatterns(pattern));
}

async function* walk(dir: string, patterns: string[][]): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const matching = patterns.filter(
      ([head]) => head !== undefined && matchSegment(entry.name, head),
    );
    if (matching.length === 0) continue;
    const full = join(dir, entry.name);
    if (entry.isFile() && matching.some((parts) => parts.length === 1)) {
      yield full;
    } else if (entry.isDirectory()) {
      const tails = matching.filter((parts) => parts.length > 1).map((parts) => parts.slice(1));
      if (tails.length > 0) yield* walk(full, tails);
    }
  }
}
