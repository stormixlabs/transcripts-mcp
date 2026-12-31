import type { AdapterRegistry, TranscriptAdapter } from "@transcripts-mcp/core";

import type { GrepHit, GrepMode, GrepQuery } from "./types.ts";

import { stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import {
  availableAdapterRoots,
  createJsonlReadStream,
  isCompressedJsonl,
  walkGlob,
} from "@transcripts-mcp/core";

import {
  defaultHitLimit,
  maxFileSizeBytes,
  maxGrepLineBytes,
  maxGrepPatternLength,
  maxScanBytes,
  scanTimeoutMs,
} from "./constants.ts";
import { selectedAdapters } from "./utils.ts";

type SearchPlainFiles = (
  adapter: TranscriptAdapter,
  root: string,
  limit: number,
) => Promise<GrepHit[] | undefined>;

export async function scanGrep(
  registry: AdapterRegistry,
  query: GrepQuery,
  options: ScanOptions = {},
  searchPlainFiles?: SearchPlainFiles,
): Promise<GrepHit[]> {
  const lineMatches = compileLineMatcher(query.query, query.mode ?? "plain");
  const limit = query.limit ?? defaultHitLimit;
  const budget = createScanBudget(options);
  const oversized: OversizedInput = { files: 0, lines: 0 };
  const hits: GrepHit[] = [];
  let spent: GrepScanLimitError | undefined;
  let searchedNatively = false;
  if (limit < 1) return hits;
  for (const adapter of selectedAdapters(registry, query.provider)) {
    if (!(await adapter.isAvailable())) continue;
    for (const root of await availableAdapterRoots(adapter)) {
      const plainHits = await searchPlainFiles?.(adapter, root, limit - hits.length);
      if (plainHits !== undefined) {
        searchedNatively = true;
        hits.push(...plainHits);
        if (hits.length >= limit) return hits;
      }
      // Native search has no scan budget, so the remaining roots still get it.
      if (spent !== undefined) continue;
      const onlyArchives = plainHits !== undefined;
      try {
        for await (const hit of streamScanHits(
          adapter,
          root,
          onlyArchives,
          lineMatches,
          budget,
          oversized,
        )) {
          hits.push(hit);
          if (hits.length >= limit) return hits;
        }
      } catch (error) {
        if (!(error instanceof GrepScanLimitError)) throw error;
        spent = error;
      }
    }
  }
  if (spent !== undefined && hits.length === 0 && !searchedNatively) throw spent;
  const reasons = [spent?.message, describeOversized(oversized)].filter(Boolean);
  if (reasons.length > 0) options.onPartial?.(reasons.join(". "));
  return hits;
}

interface OversizedInput {
  files: number;
  lines: number;
}

function describeOversized({ files, lines }: OversizedInput): string {
  const parts: string[] = [];
  if (files > 0) {
    parts.push(`${files} ${files === 1 ? "file" : "files"} over ${maxFileSizeBytes} bytes`);
  }
  if (lines > 0) {
    parts.push(`${lines} ${lines === 1 ? "line" : "lines"} over ${maxGrepLineBytes} bytes`);
  }
  return parts.length === 0 ? "" : `Not fully searched: ${parts.join(" and ")}`;
}

class GrepScanLimitError extends Error {}

interface ScanOptions {
  maxBytes?: number;
  timeoutMs?: number;
  now?: () => number;
  onPartial?: (reason: string) => void;
}

function validateGrepPattern(query: string, mode: GrepMode): RegExp | undefined {
  if (query.length > maxGrepPatternLength) {
    throw new Error(`Grep pattern exceeds ${maxGrepPatternLength} characters`);
  }
  if (mode === "regex") {
    if (hasUnsafeBacktrackingFeature(query) || hasMultipleVariableQuantifiers(query)) {
      throw new Error(
        "Unsafe regex: ambiguous repetition, quantified groups, lookarounds, and backreferences are not supported",
      );
    }
    try {
      return new RegExp(query, "i");
    } catch (error) {
      const message = error instanceof Error ? error.message : "invalid syntax";
      throw new Error(`Invalid regex: ${message}`, { cause: error });
    }
  }
  return undefined;
}

function compileLineMatcher(query: string, mode: GrepMode): (line: string) => boolean {
  const pattern = validateGrepPattern(query, mode);
  if (mode === "regex") {
    if (pattern === undefined) throw new Error("Regex validation did not compile a pattern");
    return (line) => pattern.test(line);
  }
  const needle = query.toLowerCase();
  if (mode === "plain") return (line) => line.toLowerCase().includes(needle);
  return (line) => fuzzyIncludes(line.toLowerCase(), needle);
}

function fuzzyIncludes(haystack: string, needle: string): boolean {
  let from = 0;
  for (const char of needle) {
    const at = haystack.indexOf(char, from);
    if (at === -1) return false;
    from = at + 1;
  }
  return needle.length > 0;
}

async function* streamScanHits(
  adapter: TranscriptAdapter,
  root: string,
  onlyArchives: boolean,
  lineMatches: (line: string) => boolean,
  budget: ScanBudget,
  oversized: OversizedInput,
): AsyncIterable<GrepHit> {
  const patterns = [adapter.sessionFiles].flat();
  const remaining = onlyArchives
    ? patterns.filter((pattern) => !pattern.toLowerCase().endsWith(".jsonl"))
    : patterns;
  if (remaining.length === 0) return;
  for await (const filePath of walkGlob(root, remaining)) {
    if (onlyArchives && !isCompressedJsonl(filePath)) continue;
    assertScanBudget(budget);
    const info = await stat(filePath);
    if (info.size > maxFileSizeBytes) {
      oversized.files += 1;
      continue;
    }
    let lineNumber = 0;
    for await (const line of readBoundedLines(filePath, budget, oversized)) {
      lineNumber += 1;
      if (line === undefined || !lineMatches(line)) continue;
      const message = adapter.parseRawLine(line);
      if (message === null) continue;
      yield {
        path: filePath,
        lineNumber,
        message,
        provider: adapter.id,
        sessionId: adapter.sessionIdFromPath(filePath),
      };
    }
  }
}

/** Yields undefined for a line over the limit, so later lines keep their numbers. */
async function* readBoundedLines(
  filePath: string,
  budget: ScanBudget,
  oversized: OversizedInput,
): AsyncIterable<string | undefined> {
  const chunks: AsyncIterable<Buffer> = createJsonlReadStream(filePath);
  let lineParts: Buffer[] = [];
  let lineBytes = 0;
  let fileBytes = 0;
  const finishLine = (): string | undefined => {
    const parts = lineParts;
    const bytes = lineBytes;
    lineParts = [];
    lineBytes = 0;
    if (bytes > maxGrepLineBytes) {
      oversized.lines += 1;
      return undefined;
    }
    const complete = Buffer.concat(parts, bytes);
    return complete.subarray(0, complete.at(-1) === 13 ? bytes - 1 : bytes).toString("utf8");
  };
  for await (const data of chunks) {
    fileBytes += data.length;
    budget.bytes += data.length;
    assertScanBudget(budget);
    if (fileBytes > maxFileSizeBytes) {
      oversized.files += 1;
      return;
    }
    let start = 0;
    for (;;) {
      const newline = data.indexOf(10, start);
      const segment = data.subarray(start, newline === -1 ? data.length : newline);
      lineBytes += segment.length;
      if (lineBytes > maxGrepLineBytes) lineParts = [];
      else if (segment.length > 0) lineParts.push(segment);
      if (newline === -1) break;
      yield finishLine();
      start = newline + 1;
    }
  }
  if (lineBytes > 0) yield finishLine();
}

interface ScanBudget {
  bytes: number;
  maxBytes: number;
  now: () => number;
  startedAt: number;
  timeoutMs: number;
}

function createScanBudget(limits: ScanOptions): ScanBudget {
  const now = limits.now ?? performance.now.bind(performance);
  return {
    bytes: 0,
    maxBytes: limits.maxBytes ?? maxScanBytes,
    now,
    startedAt: now(),
    timeoutMs: limits.timeoutMs ?? scanTimeoutMs,
  };
}

function assertScanBudget(budget: ScanBudget): void {
  if (budget.bytes > budget.maxBytes) {
    throw new GrepScanLimitError(`Grep scan exceeds ${budget.maxBytes} bytes`);
  }
  if (budget.now() - budget.startedAt > budget.timeoutMs) {
    throw new GrepScanLimitError(`Grep scan exceeds ${budget.timeoutMs} milliseconds`);
  }
}

function hasUnsafeBacktrackingFeature(pattern: string): boolean {
  if (/\\[1-9]/.test(pattern) || /\(\?(?:[=!]|<[=!])/.test(pattern)) return true;
  let escaped = false;
  let inCharacterClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "[") {
      inCharacterClass = true;
      continue;
    }
    if (char === "]") {
      inCharacterClass = false;
      continue;
    }
    if (!inCharacterClass && char === ")") {
      const quantifier = pattern[index + 1];
      if (quantifier === "+" || quantifier === "*" || quantifier === "{") return true;
    }
  }
  return false;
}

function hasMultipleVariableQuantifiers(pattern: string): boolean {
  let escaped = false;
  let inCharacterClass = false;
  let quantifiers = 0;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "[") {
      inCharacterClass = true;
      continue;
    }
    if (char === "]") {
      inCharacterClass = false;
      continue;
    }
    if (inCharacterClass) continue;
    if (char === "*" || char === "+" || (char === "?" && pattern[index - 1] !== "(")) {
      quantifiers += 1;
    } else if (char === "{") {
      const close = pattern.indexOf("}", index + 1);
      if (close !== -1 && pattern.slice(index + 1, close).includes(",")) quantifiers += 1;
    }
    if (quantifiers > 1) return true;
  }
  return false;
}
