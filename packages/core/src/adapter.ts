import type { ZodType } from "zod";

import type {
  ListOptions,
  Message,
  ReadSessionOptions,
  Session,
  SessionRef,
  SessionSummary,
} from "./types";

import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { walkGlob, type GlobPattern } from "./glob";
import {
  parseJsonLine,
  readHeadJsonlLines,
  readJsonlLines,
  readLastJsonlLine,
  type ParseJsonLineResult,
} from "./jsonl";
import {
  matchesCwdFilter,
  normalizeCwd,
  resolveTranscriptFile,
  resolveTranscriptRoot,
} from "./paths";

type SessionListOptions = (ListOptions & { fileMetadataOnly?: false }) | { fileMetadataOnly: true };

export interface TranscriptAdapter {
  readonly id: string;
  readonly displayName: string;
  root(): string;
  roots?(): string[];
  isAvailable(): Promise<boolean>;
  listSessions(opts: SessionListOptions): AsyncIterable<SessionSummary>;
  readSession(ref: SessionRef, options?: ReadSessionOptions): Promise<Session>;
  parseRawLine(text: string): Message | null;
  cwdFromRawLine(text: string): string | undefined;
  sessionIdFromPath(path: string): string;
  readonly sessionFiles: GlobPattern;
}

interface JsonlAdapterSpec<TLine> {
  id: string;
  displayName: string;
  root: () => string;
  roots?: () => string[];
  sessionFiles: GlobPattern;
  sessionIdFromPath: (path: string) => string;
  lineSchema: ZodType<TLine>;
  toMessage: (line: TLine) => Message | null;
  titleFromLine?: (line: TLine) => string | undefined;
  cwdFromLine?: (line: TLine) => string | undefined;
  timestampFromLine?: (line: TLine) => Date | undefined;
  projectSlugFromPath?: (path: string) => string | undefined;
}

type LineMapResult = { kind: "message"; message: Message } | { kind: "skip" } | { kind: "error" };

export function defineJsonlAdapter<TLine>(spec: JsonlAdapterSpec<TLine>): TranscriptAdapter {
  const parseLine = (text: string) => parseJsonLine(text, spec.lineSchema);

  const mapLine = (line: TLine): LineMapResult => {
    try {
      const message = spec.toMessage(line);
      if (message === null) return { kind: "skip" };
      return { kind: "message", message };
    } catch {
      return { kind: "error" };
    }
  };

  const parseRawLine = (text: string): Message | null => {
    const parsed = parseLine(text);
    if (!parsed.ok) return null;
    const mapped = mapLine(parsed.value);
    switch (mapped.kind) {
      case "message":
        return mapped.message;
      case "skip":
      case "error":
        return null;
      default: {
        const exhaustive: never = mapped;
        return exhaustive;
      }
    }
  };

  const cwdFromRawLine = (text: string): string | undefined => {
    const parsed = parseLine(text);
    if (!parsed.ok) return undefined;
    return spec.cwdFromLine?.(parsed.value);
  };

  const metadataFromLine = (line: TLine) => {
    const mapped = mapLine(line);
    const messageTimestamp = mapped.kind === "message" ? mapped.message.timestamp : undefined;
    return {
      title: spec.titleFromLine?.(line),
      cwd: spec.cwdFromLine?.(line),
      timestamp: spec.timestampFromLine?.(line) ?? messageTimestamp,
    };
  };

  return {
    id: spec.id,
    displayName: spec.displayName,
    root: spec.root,
    roots: () => adapterRoots(spec),
    async isAvailable() {
      return (await availableAdapterRoots(spec)).length > 0;
    },
    async *listSessions(opts: SessionListOptions = {}) {
      if (!opts.fileMetadataOnly && opts.provider !== undefined && opts.provider !== spec.id)
        return;
      const roots = await availableAdapterRoots(spec);
      const files = await collectSessionFiles(roots, spec);
      if (opts.fileMetadataOnly) {
        yield* files;
        return;
      }
      let seenCursor = opts.cursor === undefined;
      let yielded = 0;

      for (const file of files) {
        const summary = await summarizeSession(spec, file, opts, parseLine, metadataFromLine);
        if (summary === undefined) continue;
        if (!seenCursor) {
          if (summary.path === opts.cursor || summary.id === opts.cursor) {
            seenCursor = true;
          }
          continue;
        }
        yield summary;
        yielded += 1;
        if (opts.limit !== undefined && yielded >= opts.limit) return;
      }
    },
    async readSession(ref: SessionRef, options: ReadSessionOptions = {}) {
      const filePath = await resolveSessionPath(spec, ref);
      const info = await stat(filePath);
      const messages: Message[] = [];
      let title: string | undefined;
      let cwd: string | undefined;
      let startedAt: Date | undefined;
      let endedAt: Date | undefined;
      let parseErrors = 0;
      let messageCount = 0;
      const messageLimit = options.messageLimit ?? Number.POSITIVE_INFINITY;

      for await (const text of readJsonlLines(filePath)) {
        const parsed = parseLine(text);
        if (!parsed.ok) {
          if (text.trim().length === 0) continue;
          if (parsed.reason === "invalid-json") parseErrors += 1;
          continue;
        }
        title ??= spec.titleFromLine?.(parsed.value);
        cwd ??= spec.cwdFromLine?.(parsed.value);
        const extractedTime = spec.timestampFromLine?.(parsed.value);
        startedAt ??= extractedTime;
        if (extractedTime !== undefined) endedAt = extractedTime;

        const mapped = mapLine(parsed.value);
        switch (mapped.kind) {
          case "message":
            messageCount += 1;
            if (messages.length < messageLimit) messages.push(mapped.message);
            options.onMessagesRetained?.(messages.length);
            startedAt ??= mapped.message.timestamp;
            if (mapped.message.timestamp !== undefined) endedAt = mapped.message.timestamp;
            break;
          case "skip":
            break;
          case "error":
            parseErrors += 1;
            break;
          default: {
            const exhaustive: never = mapped;
            return exhaustive;
          }
        }
      }

      return {
        id: spec.sessionIdFromPath(filePath),
        provider: spec.id,
        title,
        cwd,
        projectSlug: spec.projectSlugFromPath?.(filePath),
        startedAt,
        endedAt,
        messageCount,
        parseErrors,
        path: filePath,
        mtime: info.mtime,
        messages,
      };
    },
    parseRawLine,
    cwdFromRawLine,
    sessionIdFromPath: spec.sessionIdFromPath,
    sessionFiles: spec.sessionFiles,
  };
}

export function adapterRoots(adapter: Pick<TranscriptAdapter, "root" | "roots">): string[] {
  return [...new Set((adapter.roots?.() ?? [adapter.root()]).map((root) => resolve(root)))];
}

export async function availableAdapterRoots(
  adapter: Pick<TranscriptAdapter, "root" | "roots">,
): Promise<string[]> {
  const roots = new Map<string, string>();
  for (const root of adapterRoots(adapter)) {
    try {
      const canonical = await resolveTranscriptRoot(root);
      const key = normalizeCwd(canonical);
      if (!roots.has(key) && (await stat(canonical)).isDirectory()) roots.set(key, root);
    } catch {
      continue;
    }
  }
  return [...roots.values()];
}

async function* walkSessionFiles(
  roots: readonly string[],
  pattern: GlobPattern,
): AsyncGenerator<string> {
  for (const root of roots) yield* walkGlob(root, pattern);
}

async function collectSessionFiles<TLine>(
  roots: readonly string[],
  spec: JsonlAdapterSpec<TLine>,
): Promise<SessionSummary[]> {
  const files: SessionSummary[] = [];
  for await (const absolutePath of walkSessionFiles(roots, spec.sessionFiles)) {
    const info = await stat(absolutePath).catch(() => undefined);
    if (!info?.isFile()) continue;
    files.push({
      path: absolutePath,
      mtime: info.mtime,
      id: spec.sessionIdFromPath(absolutePath),
      provider: spec.id,
      projectSlug: spec.projectSlugFromPath?.(absolutePath),
    });
  }
  files.sort((left, right) => {
    const delta = right.mtime.getTime() - left.mtime.getTime();
    if (delta !== 0) return delta;
    if (left.path < right.path) return -1;
    if (left.path > right.path) return 1;
    return 0;
  });
  return files;
}

const summaryHeadLines = 64;

async function summarizeSession<TLine>(
  spec: JsonlAdapterSpec<TLine>,
  file: SessionSummary,
  opts: ListOptions,
  parseLine: (text: string) => ParseJsonLineResult<TLine>,
  metadataFromLine: (line: TLine) => {
    title: string | undefined;
    cwd: string | undefined;
    timestamp: Date | undefined;
  },
): Promise<SessionSummary | undefined> {
  const wantsTitle = spec.titleFromLine !== undefined;
  const wantsCwd = spec.cwdFromLine !== undefined;
  let title: string | undefined;
  let cwd: string | undefined;
  let startedAt: Date | undefined;
  let latestHeadTimestamp: Date | undefined;

  for await (const text of readHeadJsonlLines(file.path, summaryHeadLines)) {
    const meta = metadataFromParsed(text, parseLine, metadataFromLine);
    if (meta === undefined) continue;
    title ??= meta.title;
    cwd ??= meta.cwd;
    startedAt ??= meta.timestamp;
    if (meta.timestamp !== undefined) latestHeadTimestamp = meta.timestamp;
    const titleDone = !wantsTitle || title !== undefined;
    const cwdDone = !wantsCwd || cwd !== undefined;
    if (titleDone && cwdDone && startedAt !== undefined) break;
  }

  const timestamp = startedAt ?? file.mtime;
  if (opts.since !== undefined && timestamp < opts.since) return undefined;
  if (opts.until !== undefined && timestamp > opts.until) return undefined;
  const queryCwd = opts.cwd;
  const needsTailCwd = queryCwd !== undefined && !matchesCwdFilter(queryCwd, cwd, file.projectSlug);
  if (needsTailCwd && (cwd !== undefined || !wantsCwd)) return undefined;

  const last = await readLastJsonlLine(file.path);
  const lastMeta =
    last === null ? undefined : metadataFromParsed(last, parseLine, metadataFromLine);
  if (needsTailCwd && !matchesCwdFilter(queryCwd, lastMeta?.cwd, file.projectSlug))
    return undefined;

  return {
    ...file,
    title: title ?? lastMeta?.title,
    cwd: cwd ?? lastMeta?.cwd,
    startedAt,
    endedAt: lastMeta?.timestamp ?? latestHeadTimestamp,
  };
}

function metadataFromParsed<TLine>(
  text: string,
  parseLine: (text: string) => ParseJsonLineResult<TLine>,
  metadataFromLine: (line: TLine) => {
    title: string | undefined;
    cwd: string | undefined;
    timestamp: Date | undefined;
  },
) {
  const parsed = parseLine(text);
  if (!parsed.ok) return undefined;
  return metadataFromLine(parsed.value);
}

async function resolveSessionPath<TLine>(
  spec: JsonlAdapterSpec<TLine>,
  ref: SessionRef,
): Promise<string> {
  if (ref.provider !== spec.id) {
    throw new Error(`Adapter ${spec.id} cannot read provider ${ref.provider}`);
  }
  const roots = await availableAdapterRoots(spec);
  if (ref.path !== undefined) {
    const canonicalRoots = await Promise.all(roots.map(resolveTranscriptRoot));
    const canonicalPath = await resolveTranscriptFile(ref.path, canonicalRoots, spec.sessionFiles);
    if (spec.sessionIdFromPath(canonicalPath) !== ref.id) {
      throw new Error(`Session id does not match session path: ${ref.provider}/${ref.id}`);
    }
    return canonicalPath;
  }

  let match: string | undefined;
  for await (const absolutePath of walkSessionFiles(roots, spec.sessionFiles)) {
    if (spec.sessionIdFromPath(absolutePath) !== ref.id) continue;
    if (match !== undefined)
      throw new Error(`Multiple sessions match ${ref.provider}/${ref.id}; provide a session path`);
    match = absolutePath;
  }
  if (match !== undefined) return match;
  throw new Error(`Session not found: ${ref.provider}/${ref.id}`);
}
