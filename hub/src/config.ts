// Bot settings: environment variables first, then hub/.env (git-ignored).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export const hubRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
export const repoRoot = join(hubRoot, "..");

export interface BotConfig {
  token: string;
  appId: string;
  guildId: string;
  home: string; // the bot's own folder: clean brain clone lives in <home>/brain
  brainRepoUrl: string;
  /** "" when UNITAS_BOT_CODE=0: then the bot answers without the project code. */
  projectRepoUrl: string;
  projectBranch: string;
  claudePath: string;
  model: string;
  perHour: number;
  extraAllow: string[];
  timeoutMs: number;
  /** Channels (names without # or IDs) where the bot reads recent messages and everyone shares one conversation. */
  sharedChannels: string[];
  historyLimit: number;
  /** GitHub token for /review (Unitas approves, comments and merges with it). "" = reviews are off. */
  githubToken: string;
  /** "owner/name" of the brain and the project repo (from unitas.config.json). */
  repos: { brain: string; project: string };
  reviewsPerHour: number;
  reviewTimeoutMs: number;
}

/** KEY=value lines; # starts a comment (also after a value); quotes around the value are removed. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    if (/^".*"$|^'.*'$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/(^|\s+)#.*$/, "").trim();
    out[m[1]] = value;
  }
  return out;
}

export class ConfigError extends Error {}

export function loadBotConfig(env: NodeJS.ProcessEnv = process.env, envFile = join(hubRoot, ".env")): BotConfig {
  const file = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
  const get = (k: string) => (env[k] ?? file[k] ?? "").trim();
  const missing = ["DISCORD_TOKEN", "DISCORD_APP_ID", "DISCORD_GUILD_ID"].filter((k) => !get(k));
  if (missing.length) throw new ConfigError(`missing ${missing.join(", ")}: copy hub/.env.example to hub/.env and fill it in (see hub/README.md)`);
  for (const k of ["DISCORD_APP_ID", "DISCORD_GUILD_ID"]) if (!/^\d{5,25}$/.test(get(k))) throw new ConfigError(`${k} must be a Discord ID (digits only)`);

  const unitas = JSON.parse(readFileSync(join(repoRoot, "unitas.config.json"), "utf8")) as {
    brainRepo: string;
    project: { repo: string; defaultBranch?: string };
  };
  const code = !/^(0|false|no|off)$/i.test(get("UNITAS_BOT_CODE"));
  const perHour = Number(get("UNITAS_BOT_PER_HOUR") || 20);
  return {
    token: get("DISCORD_TOKEN"),
    appId: get("DISCORD_APP_ID"),
    guildId: get("DISCORD_GUILD_ID"),
    home: get("UNITAS_BOT_HOME") || join(env.LOCALAPPDATA || join(homedir(), ".local", "share"), "unitas-bot"),
    brainRepoUrl: `https://github.com/${unitas.brainRepo}.git`,
    projectRepoUrl: code ? `https://github.com/${unitas.project.repo}.git` : "",
    projectBranch: unitas.project.defaultBranch || "main",
    claudePath: get("CLAUDE_PATH") || "claude",
    model: get("UNITAS_BOT_MODEL"),
    perHour: Number.isFinite(perHour) && perHour > 0 ? perHour : 20,
    extraAllow: get("UNITAS_BOT_ALLOW").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    timeoutMs: 180_000,
    sharedChannels: (get("UNITAS_BOT_CHANNELS") || "unitas")
      .split(",")
      .map((s) => s.trim().replace(/^#/, "").toLowerCase())
      .filter((s) => s && s !== "none"),
    historyLimit: Math.max(5, Math.min(100, Number(get("UNITAS_BOT_HISTORY") || 40) || 40)),
    githubToken: get("UNITAS_BOT_GITHUB_TOKEN"),
    repos: { brain: unitas.brainRepo, project: unitas.project.repo },
    reviewsPerHour: Math.max(1, Math.min(30, Number(get("UNITAS_BOT_REVIEWS_PER_HOUR") || 6) || 6)),
    reviewTimeoutMs: 600_000,
  };
}
