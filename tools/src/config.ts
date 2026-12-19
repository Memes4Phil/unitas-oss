// Where things are: the brain clone, the user's brain ID, the per-machine state file, the config.
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export interface Caps {
  core: number;
  topic: number;
  decision: number;
  person: number;
  personRecent: number;
  glossary: number;
  openQuestions: number;
  readme: number;
  journal: number;
  libraryCard?: number; // characters per library card
  libraryIndex?: number; // characters in brain/library/INDEX.md
  libraryFileBytes?: number; // bytes per library file (GitHub refuses files over 100 MB)
  inbox?: number; // characters per heads-up inbox (brain/inbox/<id>.md)
}

export interface Config {
  name: string;
  /**
   * `repo` is the project on GitHub, "owner/name": sessions are matched to it exactly (project.ts).
   * `remotePattern` is optional and only counts when it is an owner/name itself (a fork or mirror).
   */
  project: { name: string; repo: string; remotePattern?: string; defaultBranch: string };
  brainRepo: string;
  brief: { maxChars: number; firstSessionDays: number; entriesPerPerson: number };
  caps: Caps;
  /** The PostToolUse hook that hands the agent the topic for the file it touches. */
  topicHook?: { ignore?: string[]; maxPerSession?: number };
  /** Decision numbers are handed out from brain/decisions/numbers.md, starting here. */
  decisions?: { firstNumber?: number; projectLog?: string };
  /** Heads-ups in open chats: brain pull at most every pullMinutes; an open heads-up is shown again after remindHours. */
  headsUps?: { pullMinutes?: number; remindHours?: number };
}

/** The brain repo root that this code file lives in (tools/src/config.ts -> repo root). */
export const codeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadConfig(root: string = codeRoot): Config {
  return JSON.parse(readFileSync(join(root, "unitas.config.json"), "utf8")) as Config;
}

/** The template's placeholder repos are still in the config: `init` hasn't been run in this brain. */
export function notInitialised(config: Pick<Config, "project" | "brainRepo">): boolean {
  return config.brainRepo === "your-org/your-team-brain" || config.project.repo === "your-org/your-project";
}

/** TEAM_BRAIN_DIR, falling back to the repo this code runs from. */
export function brainDir(): string {
  const env = process.env.TEAM_BRAIN_DIR;
  return env && env.trim() ? resolve(env.trim()) : codeRoot;
}

/**
 * Written by `setup`: this machine's brain ID and brain clone. The environment variables win; the file is the
 * fallback for programs that never see them (on macOS and Linux, apps started from the Dock or a launcher
 * don't read the shell profile).
 *
 * `home` is for a caller that was handed a home folder of its own (setup's `home` option, which the tests
 * use): the file is then below that folder and UNITAS_SETUP_FILE is not looked at, so nothing can land in
 * a real home folder by accident.
 */
export function setupFile(home?: string): string {
  if (home) return join(home, ".unitas", "setup.json");
  return process.env.UNITAS_SETUP_FILE ?? join(homedir(), ".unitas", "setup.json");
}

export interface SetupFile {
  user?: string;
  dir?: string;
  /** The project repo ("owner/name") and the brain repo, so the hook shim knows where it belongs even when the clone is gone. */
  project?: string;
  brain?: string;
}

export function readSetup(file: string = setupFile()): SetupFile {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const s = (k: string) => (typeof data[k] === "string" ? (data[k] as string) : undefined);
    return { user: s("user"), dir: s("dir"), project: s("project"), brain: s("brain") };
  } catch {
    return {};
  }
}

/** Writes this machine's setup file. `user` and `dir` are the keys every installed plugin version reads. */
export function writeSetup(user: string, dir: string, repos: { project?: string; brain?: string } = {}, file: string = setupFile()): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ user, dir, ...(repos.project ? { project: repos.project } : {}), ...(repos.brain ? { brain: repos.brain } : {}) }, null, 2) + "\n");
  return file;
}

export function userId(): string {
  const id = (process.env.TEAM_BRAIN_USER || readSetup().user || "").trim().toLowerCase();
  if (!id) throw new UserError("no brain ID on this machine. Run the Unitas setup: node <brain clone>/tools/unitas.mjs setup --user <id>");
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(id)) throw new UserError(`TEAM_BRAIN_USER "${id}" is not a valid brain ID (lowercase letters, digits, dashes).`);
  return id;
}

/** An error whose message is meant for the person or agent, without a stack trace. */
export class UserError extends Error {}

// Per-machine state lives outside both repos, in the user's home folder.
export interface MachineState {
  lastSeenAt?: string; // local time, "YYYY-MM-DD HH:MM"
  lastSeenCommit?: string;
  lastPullAt?: string; // ISO time of the last background brain pull started by the message check
  sessions?: Record<string, SessionState>;
}

export interface SessionState {
  startedAt: string; // ISO time the session first started
  reminded?: boolean;
  briefAt?: string; // local "YYYY-MM-DD HH:MM" of the last brief or update this session got
  briefCommit?: string; // brain HEAD at that moment
  topics?: string[]; // brain topics already handed to this session (brain/topics/x.md)
  repos?: Record<string, boolean>; // "<project owner/name> <work tree>" (lower case, forward slashes; folderKey in project.ts) -> is it the project repo?
  headsUps?: Record<string, string>; // heads-up id -> ISO time it was last shown in this chat
  lastActiveAt?: string; // ISO time of the last brief or message check (old chats stay in the list while used)
}

export function stateFile(): string {
  return process.env.UNITAS_STATE_FILE ?? join(homedir(), ".unitas", "state.json");
}

export function readState(): MachineState {
  try {
    return JSON.parse(readFileSync(stateFile(), "utf8")) as MachineState;
  } catch {
    return {};
  }
}

export function writeState(state: MachineState): void {
  const file = stateFile();
  mkdirSync(dirname(file), { recursive: true });
  // Keep the session list short: the most recently used chats stay (a weeks-old chat still in use counts as recent).
  if (state.sessions) {
    const used = (s: SessionState) => s.lastActiveAt ?? s.startedAt;
    const entries = Object.entries(state.sessions).sort((a, b) => used(b[1]).localeCompare(used(a[1])));
    state.sessions = Object.fromEntries(entries.slice(0, 20));
  }
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
}

/** Local time as "YYYY-MM-DD HH:MM", the format journal headers use. */
export function localStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function exists(path: string): boolean {
  return existsSync(path);
}
