import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { codexAdapter, createCodexAdapter } from "../codex.ts";

const fixtureRoot = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "codex");
const sessionId = "cccccccc-dddd-4eee-8fff-000000000000";
const fixturePath = join(
  fixtureRoot,
  "sessions",
  "2026",
  "02",
  "24",
  `rollout-2026-02-24T19-37-48-${sessionId}.jsonl`,
);

describe("codex adapter", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function isolateHomes() {
    const home = await mkdtemp(join(tmpdir(), "transcripts-codex-homes-"));
    tempDirs.push(home);
    const configured = join(home, "configured");
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("CODEX_HOME", configured);
    return { home, configured, fallback: join(home, ".codex") };
  }

  async function writeRollout(root: string, filename: string, text: string) {
    const day = join(root, "sessions", "2026", "02", "24");
    await mkdir(day, { recursive: true });
    const path = join(day, filename);
    const line = JSON.stringify({
      type: "response_item",
      payload: { role: "user", content: [{ type: "input_text", text }] },
    });
    await writeFile(path, filename.endsWith(".zst") ? zstdCompressSync(line) : line);
    return realpath(path);
  }

  it("should list both homes by mtime and read a compressed rollout by path and id", async () => {
    const { configured, fallback } = await isolateHomes();
    const archiveId = "dddddddd-eeee-4fff-8000-111111111111";
    const plain = await writeRollout(configured, `rollout-${sessionId}.jsonl`, "configured home");
    const archived = await writeRollout(fallback, `rollout-${archiveId}.jsonl.zst`, "default home");
    const backup = await writeRollout(fallback, "rollout-backup.jsonl.bak", "backup");
    const wrongName = await writeRollout(fallback, "notes.jsonl.zst", "notes");
    await utimes(plain, new Date(0), new Date(0));

    const sessions = await Array.fromAsync(codexAdapter.listSessions({}));
    expect(sessions.map(({ path, id }) => ({ path, id }))).toEqual([
      { path: archived, id: archiveId },
      { path: plain, id: sessionId },
    ]);
    expect(
      (await Array.fromAsync(codexAdapter.listSessions({ cursor: archived }))).map((s) => s.path),
    ).toEqual([plain]);
    for (const path of [archived, undefined]) {
      const session = await codexAdapter.readSession({ provider: "codex", id: archiveId, path });
      expect(session.messages.map((message) => message.text)).toEqual(["default home"]);
    }
    for (const path of [backup, wrongName]) {
      await expect(
        codexAdapter.readSession({ provider: "codex", id: "backup", path }),
      ).rejects.toThrow("Session path does not match adapter session files");
    }
    await expect(
      createCodexAdapter(configured).readSession({
        provider: "codex",
        id: archiveId,
        path: archived,
      }),
    ).rejects.toThrow("Session path is outside adapter roots");
  });

  it("should use the default home when the configured home is missing or aliases the default", async () => {
    const { configured, fallback } = await isolateHomes();
    const path = await writeRollout(fallback, `rollout-${sessionId}.jsonl`, "fallback");
    expect(await codexAdapter.isAvailable()).toBe(true);
    expect((await codexAdapter.readSession({ provider: "codex", id: sessionId })).path).toBe(path);

    await symlink(fallback, configured, "junction");
    const sessions = await Array.fromAsync(codexAdapter.listSessions({}));
    expect(await Promise.all(sessions.map((session) => realpath(session.path)))).toEqual([path]);
  });

  it("should require a path for an id shared by two homes", async () => {
    const { configured, fallback } = await isolateHomes();
    const name = `rollout-${sessionId}.jsonl`;
    const plain = await writeRollout(configured, name, "active");
    const archived = await writeRollout(fallback, `${name}.zst`, "archive");
    await expect(codexAdapter.readSession({ provider: "codex", id: sessionId })).rejects.toThrow(
      "provide a session path",
    );
    expect(
      (await codexAdapter.readSession({ provider: "codex", id: sessionId, path: plain })).path,
    ).toBe(plain);
    const fromArchive = await codexAdapter.readSession({
      provider: "codex",
      id: sessionId,
      path: archived,
    });
    expect(fromArchive.messages[0]?.text).toBe("archive");
  });

  it("should return file metadata without opening the archive when enumerating for the index", async () => {
    const { fallback } = await isolateHomes();
    const path = await writeRollout(fallback, `rollout-${sessionId}.jsonl.zst`, "archived");
    await writeFile(path, "invalid Zstandard data");
    const files = await Array.fromAsync(codexAdapter.listSessions({ fileMetadataOnly: true }));
    expect(files).toEqual([
      { id: sessionId, path, provider: "codex", mtime: expect.any(Date), projectSlug: undefined },
    ]);
  });

  it("should reject a rollout reached through a junction that leaves both homes", async () => {
    const { home, configured, fallback } = await isolateHomes();
    const outside = join(home, "elsewhere");
    const name = `rollout-${sessionId}.jsonl.zst`;
    await writeRollout(outside, name, "outside homes");
    await mkdir(configured);
    await mkdir(fallback);
    await symlink(join(outside, "sessions"), join(fallback, "sessions"), "junction");
    const path = join(fallback, "sessions", "2026", "02", "24", name);
    await expect(
      codexAdapter.readSession({ provider: "codex", id: sessionId, path }),
    ).rejects.toThrow("Session path is outside adapter roots");
    expect(await Array.fromAsync(codexAdapter.listSessions({}))).toEqual([]);
  });

  it("should produce a user message when parsing a conversational fixture line", async () => {
    const lines = (await readFile(fixturePath, "utf8")).split("\n");
    const userLine = lines[1];
    expect(userLine).toBeDefined();
    const message = codexAdapter.parseRawLine(userLine ?? "");
    expect(message?.role).toBe("user");
    expect(message?.text).toBe("hello world");
  });

  it("should skip unrecognized lines when the envelope does not match", () => {
    expect(
      codexAdapter.parseRawLine(
        `{"timestamp":"2026-02-24T18:37:50.000Z","type":"event_msg","payload":{"type":"task_started"}}`,
      ),
    ).toBeNull();
    expect(codexAdapter.parseRawLine(`{"type":"noise"}`)).toBeNull();
  });

  it("should return a stable session id when given a session path", () => {
    expect(codexAdapter.sessionIdFromPath(fixturePath)).toBe(sessionId);
    expect(
      codexAdapter.sessionIdFromPath(
        "C:/Users/me/.codex/sessions/2026/02/24/rollout-2026-02-24T19-37-48-cccccccc-dddd-4eee-8fff-000000000000.jsonl",
      ),
    ).toBe(sessionId);
  });

  it("should skip unrecognized lines when reading a fixture session", async () => {
    const adapter = createCodexAdapter(fixtureRoot);
    const session = await adapter.readSession({ provider: "codex", id: sessionId });
    expect(session.id).toBe(sessionId);
    expect(session.cwd).toBe("/tmp/demo");
    expect(session.messages).toEqual([
      {
        role: "user",
        text: "hello world",
        timestamp: new Date("2026-02-24T18:37:49.000Z"),
      },
      {
        role: "system",
        text: "hello world",
        timestamp: new Date("2026-02-24T18:37:51.000Z"),
      },
    ]);
    expect(session.parseErrors).toBe(0);
  });

  it("should skip an app-context preamble when choosing a title", async () => {
    const root = await mkdtemp(join(tmpdir(), "transcripts-codex-"));
    tempDirs.push(root);
    const titledId = "dddddddd-eeee-4fff-8000-111111111111";
    const sessionDir = join(root, "sessions", "2026", "09", "05");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, `rollout-2026-09-05T22-10-44-${titledId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: "2026-09-05T20:10:44.311Z",
          type: "session_meta",
          payload: { session_id: titledId, cwd: "/tmp/demo" },
        }),
        JSON.stringify({
          timestamp: "2026-09-05T20:10:44.312Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<app-context> # Codex desktop context - You are running inside the Codex app</app-context>",
              },
            ],
          },
        }),
        JSON.stringify({
          timestamp: "2026-09-05T20:10:45.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "add slugifyCwd for Cursor project folders" }],
          },
        }),
      ].join("\n")}\n`,
    );
    const adapter = createCodexAdapter(root);
    const session = await adapter.readSession({ provider: "codex", id: titledId });
    expect(session.title).toBe("add slugifyCwd for Cursor project folders");
  });
});
