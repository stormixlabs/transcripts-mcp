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
  const hits: GrepHit[] = [];
  if (limit < 1) return hits;
  for (const adapter of selectedAdapters(registry, query.provider)) {
    if (!(await adapter.isAvailable())) continue;
    for (const root of await availableAdapterRoots(adapter)) {
      const plainHits = await searchPlainFiles?.(adapter, root, limit - hits.length);
      if (plainHits !== undefined) {
        hits.push(...plainHits);
        if (hits.length >= limit) return hits;
      }
      const onlyArchives = plainHits !== undefined;
      try {
        for await (const hit of streamScanHits(adapter, root, onlyArchives, lineMatches, budget)) {
          hits.push(hit);
          if (hits.length >= limit) return hits;
        }
      } catch (error) {
        if (!(error instanceof GrepScanLimitError) || hits.length === 0) throw error;
        options.onPartial?.(error.message);
        return hits;
      }
    }
  }
  return hits;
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
      throw new GrepScanLimitError(`Grep file exceeds ${maxFileSizeBytes} bytes: ${filePath}`);
    }
    let lineNumber = 0;
    for await (const line of readBoundedLines(filePath, budget)) {
      lineNumber += 1;
      if (!lineMatches(line)) continue;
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

async function* readBoundedLines(filePath: string, budget: ScanBudget): AsyncIterable<string> {
  const chunks: AsyncIterable<Buffer> = createJsonlReadStream(filePath);
  let lineParts: Buffer[] = [];
  let lineBytes = 0;
  let fileBytes = 0;
  for await (const data of chunks) {
    fileBytes += data.length;
    budget.bytes += data.length;
    if (fileBytes > maxFileSizeBytes) {
      throw new GrepScanLimitError(`Grep file exceeds ${maxFileSizeBytes} bytes: ${filePath}`);
    }
    assertScanBudget(budget);
    let start = 0;
    for (;;) {
      const newline = data.indexOf(10, start);
      const end = newline === -1 ? data.length : newline;
      const segment = data.subarray(start, end);
      lineBytes += segment.length;
      if (lineBytes > maxGrepLineBytes) {
        throw new GrepScanLimitError(`Grep line exceeds ${maxGrepLineBytes} bytes: ${filePath}`);
      }
      if (segment.length > 0) lineParts.push(segment);
      if (newline === -1) break;
      const complete = Buffer.concat(lineParts, lineBytes);
      const contentBytes = complete.at(-1) === 13 ? lineBytes - 1 : lineBytes;
      yield complete.subarray(0, contentBytes).toString("utf8");
      lineParts = [];
      lineBytes = 0;
      start = newline + 1;
    }
  }
  if (lineBytes > 0) {
    const complete = Buffer.concat(lineParts, lineBytes);
    const contentBytes = complete.at(-1) === 13 ? lineBytes - 1 : lineBytes;
    yield complete.subarray(0, contentBytes).toString("utf8");
  }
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
