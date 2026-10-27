import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { discoverClaudeHomes } from "../claude-homes.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function homeFixture() {
  const dir = await mkdtemp(join(tmpdir(), "claude-homes-"));
  tempDirs.push(dir);
  const home = await realpath(dir);
  vi.stubEnv("CLAUDE_HOME", "");
  vi.stubEnv("CLAUDE_CONFIG_DIR", "");
  return home;
}

describe("Claude home discovery", () => {
  it("should combine default, sibling, environment, and all T3 Claude homes", async () => {
    const homeDir = await homeFixture();
    const settingsPath = join(homeDir, "settings.json");
    for (const name of [
      ".claude",
      ".claude-personal",
      "proxy-claude",
      "work-claude",
      "env-claude",
      "config-claude",
    ]) {
      await mkdir(join(homeDir, name, "projects"), { recursive: true });
    }
    await mkdir(join(homeDir, ".claude-monitor"));
    await writeFile(
      settingsPath,
      JSON.stringify({
        providerInstances: {
          first: { driver: "claudeAgent", config: { homePath: join(homeDir, "proxy-claude") } },
          second: { driver: "claudeAgent", enabled: false, config: { homePath: "~/work-claude" } },
          duplicate: { driver: "claudeAgent", config: { homePath: join(homeDir, ".claude") } },
          default: { driver: "claudeAgent", config: { homePath: "" } },
          other: { driver: "codex", config: { homePath: join(homeDir, "codex") } },
        },
      }),
    );
    vi.stubEnv("CLAUDE_HOME", join(homeDir, "env-claude"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(homeDir, "config-claude"));
    expect(discoverClaudeHomes({ homeDir, t3SettingsPath: settingsPath }).sort()).toEqual(
      [".claude", ".claude-personal", "proxy-claude", "work-claude", "env-claude", "config-claude"]
        .map((name) => join(homeDir, name))
        .sort(),
    );
  });

  it("should retain the default home when T3 settings are missing or invalid", async () => {
    const homeDir = await homeFixture();
    expect(discoverClaudeHomes({ homeDir })).toEqual([join(homeDir, ".claude")]);
    const settingsPath = join(homeDir, "settings.json");
    await writeFile(settingsPath, "invalid json");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(discoverClaudeHomes({ homeDir, t3SettingsPath: settingsPath })).toEqual([
      join(homeDir, ".claude"),
    ]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
