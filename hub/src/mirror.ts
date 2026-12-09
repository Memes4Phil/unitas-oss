// The bot's own clean clones: the brain, and (read-only) the project code. Claude Code answers from these,
// never from a teammate's working copy: only committed files (no import/ dumps, no .env, nothing from the
// git-ignored data/private/ or deploy/private/ folders), and nobody edits in them.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { git as realGit, type GitResult } from "../../tools/src/git.ts";

type GitFn = (cwd: string, args: string[], opts?: { timeoutMs?: number }) => Promise<GitResult>;

export class Mirror {
  readonly dir: string;
  private lastPull = 0;
  private home: string;
  private name: string;
  private repoUrl: string;
  private branch: string;
  private git: GitFn;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;

  constructor(home: string, name: string, repoUrl: string, opts: { branch?: string; git?: GitFn; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
    if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`bad mirror name "${name}"`);
    this.home = home;
    this.name = name;
    this.repoUrl = repoUrl;
    this.branch = opts.branch ?? "main";
    this.git = opts.git ?? realGit;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.dir = join(home, name);
  }

  /** Clones on the first start. Uses this PC's git login (Git Credential Manager). */
  async ensure(): Promise<void> {
    if (existsSync(join(this.dir, ".git"))) return this.refresh(0);
    mkdirSync(this.home, { recursive: true });
    const r = await this.git(this.home, ["clone", "--quiet", "--depth", "50", "--branch", this.branch, this.repoUrl, this.name], { timeoutMs: 300_000 });
    if (!r.ok) throw new Error(`couldn't clone ${this.repoUrl}: ${r.stderr.trim()}`);
    this.lastPull = this.now();
  }

  /**
   * Pulls if the last pull is older than maxAgeMs. Offline or a failed pull keeps the old copy:
   * a slightly old copy is better than no answer.
   */
  async refresh(maxAgeMs = 60_000): Promise<void> {
    if (this.now() - this.lastPull < maxAgeMs) return;
    this.lastPull = this.now();
    // The clone is the bot's alone, so throwing away local changes is safe and keeps it clean.
    const fetched = await this.git(this.dir, ["fetch", "--quiet", "--depth", "50", "origin", this.branch], { timeoutMs: 30_000 });
    if (!fetched.ok) return;
    // On Windows a reset after many changed files sometimes fails ("unable to create file: File exists", a
    // file briefly held by a scanner); a later try works, but not right away. A failed reset leaves an old copy.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await this.sleep(attempt * 1500);
      const reset = await this.git(this.dir, ["reset", "--quiet", "--hard", `origin/${this.branch}`], { timeoutMs: 60_000 });
      if (reset.ok) break;
    }
    // Files that were removed from the repo must go too (e.g. a cleaned-out confidential file must not linger here).
    await this.git(this.dir, ["clean", "--quiet", "-fd"], { timeoutMs: 30_000 });
  }
}
