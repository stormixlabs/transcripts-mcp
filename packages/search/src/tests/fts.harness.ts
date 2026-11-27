import assert from "node:assert/strict";
import { mkdtemp, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRegistry } from "@transcripts-mcp/core";

import { buildIndex, searchTranscripts } from "../fts.ts";
import {
  createFixtureAdapter,
  createFixtureRoot,
  createSlugFixtureAdapter,
  messageLine,
  removeFixtureRoot,
  writeArchivedSession,
  writeSession,
  writeSlugSession,
} from "./helpers.ts";

const root = await createFixtureRoot();
const secondRoot = await createFixtureRoot();
const thirdRoot = await createFixtureRoot();
const indexDir = await mkdtemp(join(tmpdir(), "transcripts-index-"));
process.env.TRANSCRIPTS_MCP_INDEX = join(indexDir, "index.db");

try {
  const alphaPath = await writeSession(root, "alpha", [
    messageLine("user", "unique-fts-term zebra about indexing"),
    messageLine("assistant", "acknowledged"),
  ]);
  const alphaMtime = new Date("2026-09-06T00:00:00.000Z");
  await utimes(alphaPath, alphaMtime, alphaMtime);
  await writeSession(root, "beta", [
    messageLine("user", "unrelated conversation about weather"),
    messageLine("assistant", "the sky is blue"),
  ]);
  await writeSession(root, "cwd-sess", [
    messageLine("user", "cwd-term lives here", "/tmp/demo"),
    messageLine("assistant", "cwd acknowledged"),
  ]);
  await writeSlugSession(root, "v-dev-transcripts-mcp", "slug-sess", [
    messageLine("user", "vitest bench for the mcp"),
    messageLine("assistant", "slug acknowledged"),
  ]);

  const registry = createRegistry([createFixtureAdapter(root), createSlugFixtureAdapter(root)]);
  const built = await buildIndex(registry, { full: true });
  const hits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
  });
  const top = hits[0];
  if (built.messages <= 0 || built.semantic || top === undefined) {
    throw new Error("FTS index did not produce a ranked hit");
  }
  if (
    !top.text.includes("unique-fts-term") ||
    top.sessionId !== "alpha" ||
    top.provider !== "fixture"
  ) {
    throw new Error(`unexpected top hit: ${top.sessionId} ${top.text}`);
  }

  const cwdHits = await searchTranscripts(registry, {
    query: "cwd-term",
    mode: "fts",
    cwd: "/tmp/demo",
  });
  const slashCwdHits = await searchTranscripts(registry, {
    query: "cwd-term",
    mode: "fts",
    cwd: "\\tmp\\demo",
  });
  const slugHits = await searchTranscripts(registry, {
    query: "vitest",
    mode: "fts",
    cwd: "V:\\dev\\transcripts-mcp",
  });
  const roleUserHits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    role: "user",
  });
  const roleAssistantHits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    role: "assistant",
  });
  const offsetDateHits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    since: "2026-09-01T02:00:00+02:00",
    until: "2026-09-10T02:00:00+02:00",
  });
  const utcDateHits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    since: "2026-09-01T00:00:00.000Z",
    until: "2026-09-10T00:00:00.000Z",
  });
  const sinceHits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    since: "2026-09-01T00:00:00.000Z",
  });
  const untilHits = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    until: "2026-09-10T00:00:00.000Z",
  });
  const excludedByMtime = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    since: "2026-09-07T00:00:00.000Z",
  });
  const excludedByUntil = await searchTranscripts(registry, {
    query: "unique-fts-term",
    mode: "fts",
    until: "2026-09-05T00:00:00.000Z",
  });

  if (cwdHits.length !== 1 || cwdHits[0]?.sessionId !== "cwd-sess") {
    throw new Error(`cwd filter missed: ${cwdHits.map((hit) => hit.sessionId).join(",")}`);
  }
  if (slugHits.length !== 1 || slugHits[0]?.sessionId !== "slug-sess") {
    throw new Error(`slug filter missed: ${slugHits.map((hit) => hit.sessionId).join(",")}`);
  }
  if (roleUserHits.length !== 1 || roleAssistantHits.length !== 0) {
    throw new Error(
      `role filter missed: user=${roleUserHits.length} assistant=${roleAssistantHits.length}`,
    );
  }
  if (
    offsetDateHits.length !== 1 ||
    utcDateHits.length !== 1 ||
    sinceHits.length !== 1 ||
    untilHits.length !== 1 ||
    excludedByMtime.length !== 0 ||
    excludedByUntil.length !== 0 ||
    offsetDateHits[0]?.timestamp !== undefined
  ) {
    throw new Error(
      `date filter mismatch: offset=${offsetDateHits.length} utc=${utcDateHits.length} since=${sinceHits.length} until=${untilHits.length} excludedSince=${excludedByMtime.length} excludedUntil=${excludedByUntil.length}`,
    );
  }

  await writeSession(root, "scope-a", [messageLine("user", "scope-boundary-term from-a")]);
  await buildIndex(registry, { full: true });
  const firstRootHits = await searchTranscripts(registry, {
    query: "scope-boundary-term",
    mode: "fts",
  });

  const secondRegistry = createRegistry([createFixtureAdapter(secondRoot)]);
  const staleRootHits = await searchTranscripts(secondRegistry, {
    query: "scope-boundary-term",
    mode: "fts",
  });
  const unavailableRegistry = createRegistry([
    createFixtureAdapter(join(secondRoot, "unavailable")),
  ]);
  const unavailableHits = await searchTranscripts(unavailableRegistry, {
    query: "scope-boundary-term",
    mode: "fts",
  });

  await writeSession(secondRoot, "scope-b", [messageLine("user", "scope-boundary-term from-b")]);
  await buildIndex(secondRegistry, { full: true });
  const secondRootHits = await searchTranscripts(secondRegistry, {
    query: "scope-boundary-term",
    mode: "fts",
  });

  await writeSlugSession(thirdRoot, "third-project", "scope-c", [
    messageLine("user", "scope-boundary-term from-c"),
  ]);
  const multiRootRegistry = createRegistry([
    createFixtureAdapter(secondRoot),
    createSlugFixtureAdapter(thirdRoot),
  ]);
  await buildIndex(multiRootRegistry, { full: true });
  const multiRootHits = await searchTranscripts(multiRootRegistry, {
    query: "scope-boundary-term",
    mode: "fts",
  });

  await writeArchivedSession(secondRoot, "archived", [
    messageLine("assistant", "archived gearbox", "/tmp/archive"),
  ]);
  const bothRoots = createRegistry([createFixtureAdapter(root, [root, secondRoot])]);
  await buildIndex(bothRoots);
  const bothScoped = await searchTranscripts(bothRoots, { query: "scope-boundary-term" });
  assert.deepEqual(bothScoped.map((hit) => hit.sessionId).sort(), ["scope-a", "scope-b"]);
  assert.equal((await buildIndex(bothRoots)).files, 0);
  assert.deepEqual(
    (await searchTranscripts(secondRegistry, { query: "gearbox", cwd: "/tmp/archive" })).map(
      (hit) => hit.sessionId,
    ),
    ["archived"],
  );
  assert.deepEqual(await searchTranscripts(registry, { query: "gearbox" }), []);

  if (
    firstRootHits.length !== 1 ||
    staleRootHits.length !== 0 ||
    unavailableHits.length !== 0 ||
    secondRootHits.length !== 1 ||
    !secondRootHits[0]?.text.includes("from-b") ||
    multiRootHits.length !== 2 ||
    new Set(multiRootHits.map((hit) => hit.provider)).size !== 2
  ) {
    throw new Error(
      `scope mismatch: first=${firstRootHits.length} stale=${staleRootHits.length} unavailable=${unavailableHits.length} second=${secondRootHits.length} multi=${multiRootHits.length}`,
    );
  }

  await writeSession(thirdRoot, "scope-d", [messageLine("user", "scope-boundary-term from-d")]);
  const sameProviderRegistry = createRegistry([
    createFixtureAdapter(join(root, "missing"), [join(root, "missing"), secondRoot, thirdRoot]),
  ]);
  const sameProviderBuild = await buildIndex(sameProviderRegistry, { full: true });
  const sameProviderHits = await searchTranscripts(sameProviderRegistry, {
    query: "scope-boundary-term",
    mode: "fts",
    provider: "fixture",
  });
  const unchangedBuild = await buildIndex(sameProviderRegistry);
  const restrictedRegistry = createRegistry([createFixtureAdapter(secondRoot)]);
  const restrictedHits = await searchTranscripts(restrictedRegistry, {
    query: "scope-boundary-term",
    mode: "fts",
    provider: "fixture",
  });
  if (
    sameProviderHits.length !== 2 ||
    restrictedHits.length !== 1 ||
    unchangedBuild.skipped !== sameProviderBuild.files
  ) {
    throw new Error(
      "Multi-home FTS must find both roots, reuse unchanged files, and scope removed roots",
    );
  }

  console.info(
    `FTS_RESULT:${JSON.stringify({
      ok: true,
      text: top.text,
      sessionId: top.sessionId,
      provider: top.provider,
      messages: built.messages,
      cwdHits: cwdHits.length,
      slashCwdHits: slashCwdHits.length,
      slugHits: slugHits.length,
      roleUserHits: roleUserHits.length,
      offsetDateHits: offsetDateHits.length,
      utcDateHits: utcDateHits.length,
      sinceHits: sinceHits.length,
      untilHits: untilHits.length,
      excludedByMtime: excludedByMtime.length,
      excludedByUntil: excludedByUntil.length,
      authoredTimestamp: offsetDateHits[0]?.timestamp ?? null,
      firstRootHits: firstRootHits.length,
      staleRootHits: staleRootHits.length,
      unavailableHits: unavailableHits.length,
      secondRootHits: secondRootHits.length,
      multiRootHits: multiRootHits.length,
      sameProviderHits: sameProviderHits.length,
    })}`,
  );
} finally {
  await removeFixtureRoot(root);
  await removeFixtureRoot(secondRoot);
  await removeFixtureRoot(thirdRoot);
  await removeFixtureRoot(indexDir);
}
