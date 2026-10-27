import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";

import { z } from "zod";

const t3SettingsSchema = z.object({
  providerInstances: z
    .record(
      z.string(),
      z.object({
        driver: z.string(),
        config: z.object({ homePath: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

interface ClaudeHomeOptions {
  homeDir?: string;
  t3SettingsPath?: string;
}

export function discoverClaudeHomes(options: ClaudeHomeOptions = {}): string[] {
  const homeDir = options.homeDir ?? homedir();
  const candidates = [join(homeDir, ".claude")];
  for (const value of [process.env.CLAUDE_HOME, process.env.CLAUDE_CONFIG_DIR]) {
    if (value) candidates.push(expandHome(value, homeDir));
  }
  for (const entry of readdirSync(homeDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".claude-") && (entry.isDirectory() || entry.isSymbolicLink())) {
      const root = join(homeDir, entry.name);
      if (existsSync(join(root, "projects"))) candidates.push(root);
    }
  }
  const settingsPath = options.t3SettingsPath ?? join(homeDir, ".t3", "userdata", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const settings = t3SettingsSchema.parse(JSON.parse(readFileSync(settingsPath, "utf8")));
      for (const instance of Object.values(settings.providerInstances ?? {})) {
        const homePath = instance.config?.homePath;
        if (instance.driver === "claudeAgent" && homePath) {
          const expanded = expandHome(homePath, homeDir);
          if (isAbsolute(expanded)) candidates.push(expanded);
        }
      }
    } catch (error) {
      console.error(`Could not read Claude homes from T3 settings: ${settingsPath}`, error);
    }
  }
  const roots = new Map<string, string>();
  for (const candidate of candidates) {
    const root = existsSync(candidate) ? realpathSync(candidate) : resolve(candidate);
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    roots.set(key, root);
  }
  return [...roots.values()];
}

function expandHome(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homeDir, value.slice(2));
  return normalize(value);
}
