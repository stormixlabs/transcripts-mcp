import type { FileFinder, GrepCursor } from "@ff-labs/fff-bun";

import type { AdapterRegistry, TranscriptAdapter } from "@transcripts-mcp/core";

import type { CandidateHit, GrepHit, GrepQuery } from "./types.ts";

import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

import {
  globMatches,
  isCompressedJsonl,
  resolveTranscriptFile,
  resolveTranscriptRoot,
} from "@transcripts-mcp/core";

import { candidateWindow, maxFileSizeBytes, scanTimeoutMs } from "./constants.ts";
import { normalizeCandidates } from "./normalize.ts";
import { scanGrep } from "./scan.ts";

type FileFinderClass = typeof FileFinder;

const finders = new Map<string, Promise<FileFinder | undefined>>();
let nativeFailed = false;
let nativeReady: FileFinderClass | undefined;
let nativeProbe: Promise<FileFinderClass | undefined> | undefined;

export function isGrepAvailable(): boolean {
  return !nativeFailed && nativeReady !== undefined;
}

export async function grepTranscripts(
  registry: AdapterRegistry,
  query: GrepQuery,
  onPartial?: (reason: string) => void,
): Promise<GrepHit[]> {
  const Finder = await loadFileFinder();
  if (Finder === undefined) return scanGrep(registry, query, { onPartial });
  return scanGrep(registry, query, { onPartial }, async (adapter, root, limit) => {
    const finder = await finderFor(adapter.id, root, Finder);
    if (finder === undefined) return undefined;
    return normalizeCandidates(
      adapter,
      streamNativeCandidates(adapter, root, query, finder),
      limit,
    );
  });
}

async function* streamNativeCandidates(
  adapter: TranscriptAdapter,
  root: string,
  query: GrepQuery,
  finder: FileFinder,
): AsyncIterable<CandidateHit> {
  const mode = query.mode ?? "plain";
  const canonicalRoot = await resolveTranscriptRoot(root);
  let lastRelativePath: string | undefined;
  let canonicalPath: string | undefined;
  let cursor: GrepCursor | null = null;
  for (;;) {
    const result = finder.grep(query.query, {
      mode,
      smartCase: true,
      maxFileSize: maxFileSizeBytes,
      pageSize: candidateWindow,
      beforeContext: 0,
      afterContext: 0,
      cursor,
    });
    if (!result.ok) break;
    for (const item of result.value.items) {
      if (!isAdapterSessionFile(adapter, item.relativePath)) continue;
      if (isCompressedJsonl(item.relativePath)) continue;
      if (item.relativePath !== lastRelativePath) {
        lastRelativePath = item.relativePath;
        canonicalPath = await resolveTranscriptFile(
          join(root, item.relativePath),
          [canonicalRoot],
          adapter.sessionFiles,
        ).catch(() => undefined);
      }
      if (canonicalPath === undefined) continue;
      yield {
        path: join(root, relative(canonicalRoot, canonicalPath)),
        lineNumber: item.lineNumber,
        byteOffset: item.byteOffset,
        score: item.fuzzyScore,
      };
    }
    if (result.value.nextCursor === null) break;
    cursor = result.value.nextCursor;
  }
}

export function isAdapterSessionFile(
  adapter: TranscriptAdapter,
  finderRelativePath: string,
): boolean {
  return globMatches(finderRelativePath, adapter.sessionFiles);
}

function finderFor(
  provider: string,
  root: string,
  Finder: FileFinderClass,
): Promise<FileFinder | undefined> {
  const key = JSON.stringify([provider, root]);
  const cached = finders.get(key);
  if (cached !== undefined) return cached;
  const pending = createFinder(provider, root, Finder).then((finder) => {
    if (finder === undefined && finders.get(key) === pending) finders.delete(key);
    return finder;
  });
  finders.set(key, pending);
  return pending;
}

/** Release cached native finders after all grep requests have finished. */
export async function closeGrepFinders(): Promise<void> {
  const pending = [...finders.values()];
  finders.clear();
  for (const finder of pending) (await finder)?.destroy();
}

async function createFinder(
  provider: string,
  root: string,
  Finder: FileFinderClass,
): Promise<FileFinder | undefined> {
  try {
    if (!Finder.isAvailable()) {
      nativeFailed = true;
      return undefined;
    }
    const created = Finder.create({
      basePath: root,
      enableHomeDirScanning: root === resolve(homedir()),
      aiMode: true,
      cacheBudgetMaxFileSize: maxFileSizeBytes,
    });
    if (!created.ok) return undefined;
    try {
      const scanned = await created.value.waitForScan(scanTimeoutMs);
      if (scanned.ok && scanned.value) return created.value;
    } catch (error) {
      created.value.destroy();
      throw error;
    }
    created.value.destroy();
    return undefined;
  } catch (error) {
    nativeFailed = true;
    console.error(`fff unavailable for ${provider}; using streaming grep`, error);
    return undefined;
  }
}

function loadFileFinder(): Promise<FileFinderClass | undefined> {
  if (nativeFailed) return Promise.resolve(undefined);
  if (nativeReady !== undefined) return Promise.resolve(nativeReady);
  nativeProbe ??= import("@ff-labs/fff-bun")
    .then((mod) => {
      if (!mod.FileFinder.isAvailable()) {
        nativeFailed = true;
        return undefined;
      }
      nativeReady = mod.FileFinder;
      return mod.FileFinder;
    })
    .catch((error) => {
      nativeFailed = true;
      console.error("fff native probe failed; using streaming grep", error);
      return undefined;
    });
  return nativeProbe;
}

void loadFileFinder();
