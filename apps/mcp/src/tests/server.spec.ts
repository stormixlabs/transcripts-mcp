import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { toolContracts, toolNames } from "@transcripts-mcp/contracts";
import { createRegistry, defineJsonlAdapter } from "@transcripts-mcp/core";
import { IndexRebuildRequiredError } from "@transcripts-mcp/search/errors";

import { getTranscript } from "../tools/get-transcript.ts";
import { grepTranscripts } from "../tools/grep-transcripts.ts";
import { listProviders } from "../tools/list-providers.ts";
import { listSessions, registerListSessions } from "../tools/list-sessions.ts";
import { runTool } from "../utils.ts";

// The package entry also loads bun:sqlite. Run the real grep implementation in Node.
vi.mock("@transcripts-mcp/search", () => import("@transcripts-mcp/search/grep"));

const lineSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
});

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createServer", () => {
  it("should send requested progress and stop cancelled builds over MCP", () => {
    const result = spawnSync(
      "bun",
      ["--bun", join(import.meta.dirname, "build-index.harness.ts")],
      {
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("BUILD_INDEX_TOOL_OK");
  });

  it("should return tool errors when indexed search dates are invalid", () => {
    const result = spawnSync(
      "bun",
      ["--bun", join(import.meta.dirname, "search-date-validation.harness.ts")],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("SEARCH_DATE_VALIDATION_OK");
  });

  it("should expose the six transcript tools when the server is wired", () => {
    const registry = createRegistry();
    const server = new McpServer({ name: "transcripts-mcp", version: "0.0.0" });
    registerListSessions(server, registry);
    expect(server).toBeInstanceOf(McpServer);
    expect(toolNames).toEqual([
      "list_providers",
      "list_sessions",
      "get_transcript",
      "grep_transcripts",
      "search_transcripts",
      "build_index",
    ]);
  });

  it("should return a session summary when list_sessions is invoked with a fake registry", async () => {
    const { registry, sessionId } = await createFakeRegistry();
    const sessions = await listSessions(registry, { limit: 10 });
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    expect(session?.id).toBe(sessionId);
    expect(session?.provider).toBe("fake");
    expect(session?.title).toBe("hello from user");
  });

  it("should cap messages when get_transcript exceeds the limit", async () => {
    const { registry, sessionId } = await createFakeRegistry();
    const session = await getTranscript(registry, {
      provider: "fake",
      id: sessionId,
      limit: 1,
    });
    expect(session.messages).toHaveLength(1);
    expect(session.messageCount).toBe(2);
    expect(session.messages[0]?.text).toBe("hello from user");
  });

  it("should surface invalid fallback regexes as tool errors", async () => {
    const { registry } = await createFakeRegistry();
    const result = await grepTranscripts(registry, { query: "[", mode: "regex", limit: 10 });
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0]?.text).toContain("Invalid regex");
  });

  it("should return earlier grep hits with a notice when an archive exceeds a scan limit", async () => {
    const archiveRoot = await mkdtemp(join(tmpdir(), "transcripts-mcp-"));
    roots.push(archiveRoot);
    const { registry, sessionId } = await createFakeRegistry([archiveRoot]);
    const maxLineBytes = toolContracts.grepTranscripts.resourceLimits.maxLineBytes;
    await writeFile(
      join(archiveRoot, "rollout-large.jsonl.zst"),
      zstdCompressSync("x".repeat(maxLineBytes + 1)),
    );

    const result = await grepTranscripts(registry, { query: "hello", mode: "plain", limit: 10 });
    expect(JSON.parse(result.content[0]?.text ?? "null")).toMatchObject([{ sessionId }]);
    expect(result.content[1]?.text).toContain("Partial results. Not fully searched: 1 line over");
  });

  it("should preserve structured index recovery errors", async () => {
    const result = await runTool(() => Promise.reject(new IndexRebuildRequiredError(3)));
    expect(result).toMatchObject({ isError: true });
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
      code: "INDEX_REBUILD_REQUIRED",
      message: "The local search index was created by an incompatible server version.",
      actualSchemaVersion: 3,
      expectedSchemaVersion: 5,
      recovery: { tool: "build_index", arguments: { full: true } },
    });
  });

  it("should redact raw database errors and arbitrary thrown values", async () => {
    const databaseError = new Error("SQLITE_ERROR: secret query text");
    Object.assign(databaseError, { code: "SQLITE_ERROR" });
    const redacted = await runTool(() => Promise.reject(databaseError));
    expect(JSON.parse(redacted.content[0]?.text ?? "null")).toEqual({
      code: "SQLITE_ERROR",
      message: "local index database error",
    });

    const arbitrary = await runTool(() => Promise.reject({ message: "secret thrown value" }));
    expect(arbitrary.content[0]?.text).toBe("unknown error");
  });

  it("should preserve SQLite failure codes without leaking query text or paths", async () => {
    for (const code of ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_CORRUPT"]) {
      const error = Object.assign(new Error("secret transcript at /private/index.db"), { code });
      const result = await runTool(() => Promise.reject(error));
      expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({
        code,
        message: "local index database error",
      });
    }
    const error = Object.assign(new Error("secret query"), {
      code: "SQLITE_ERROR: /private/index.db",
    });
    const result = await runTool(() => Promise.reject(error));
    expect(result.content[0]?.text).not.toContain("private");
    expect(result.content[0]?.text).not.toContain("secret");
  });

  it("should count each session file once across all available provider roots", async () => {
    const secondRoot = await mkdtemp(join(tmpdir(), "transcripts-mcp-"));
    roots.push(secondRoot);
    await writeFile(join(secondRoot, "second.jsonl"), "");
    const { registry } = await createFakeRegistry([secondRoot, secondRoot]);
    const providers = await listProviders(registry);
    expect(providers).toEqual([
      {
        id: "fake",
        displayName: "Fake",
        available: true,
        sessionCount: 2,
      },
    ]);
  });
});

async function createFakeRegistry(additionalRoots: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "transcripts-mcp-"));
  roots.push(root);

  const sessionId = "sess-1";
  await writeFile(
    join(root, `${sessionId}.jsonl`),
    `${JSON.stringify({ role: "user", text: "hello from user" })}\n${JSON.stringify({ role: "assistant", text: "reply from assistant" })}\n`,
  );

  const adapter = defineJsonlAdapter({
    id: "fake",
    displayName: "Fake",
    root: () => root,
    roots: () => [root, ...additionalRoots],
    sessionFiles: ["*.jsonl", "rollout-*.jsonl.zst"],
    sessionIdFromPath: (filePath) => basename(filePath, ".jsonl"),
    lineSchema,
    toMessage: (line) => ({ role: line.role, text: line.text }),
    titleFromLine: (line) => line.text,
  });

  return { registry: createRegistry([adapter]), sessionId };
}
