// Git through execFile (no shell), so it behaves the same on Windows, macOS and Linux.
import { execFile, execFileSync } from "node:child_process";
import { UserError } from "./config.ts";

export interface GitResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

// GIT_EDITOR: no Unitas command wants an editor. Continuing a rebase would otherwise open one for the
// commit message and wait for a person who isn't there.
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C", GIT_EDITOR: "true" };

export function git(cwd: string, args: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      args,
      { cwd, env: ENV, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
        resolve({
          ok: !e,
          code: e ? (typeof e.code === "number" ? e.code : null) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
          timedOut: Boolean(e?.killed),
        });
      },
    );
    if (opts.input != null) {
      child.stdin?.end(opts.input);
    }
  });
}

/** Run git and throw with stderr when it fails. */
export async function gitOk(cwd: string, args: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<string> {
  const r = await git(cwd, args, opts);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed${r.timedOut ? " (timed out)" : ""}: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout;
}

export function gitSync(cwd: string, args: string[], timeoutMs = 5000): string | null {
  try {
    return execFileSync("git", args, { cwd, env: ENV, timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).toString();
  } catch {
    return null;
  }
}

export interface StatusEntry {
  path: string; // repo-relative, forward slashes
  code: string; // two-letter porcelain code, e.g. " M", "??", " D", "R "
  deleted: boolean;
}

/** `git status --porcelain -z`, with renames split into a delete plus an add. */
export async function status(cwd: string): Promise<StatusEntry[]> {
  const out = await gitOk(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const parts = out.split("\0").filter(Boolean);
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const path = parts[i].slice(3);
    if (code[0] === "R" || code[0] === "C") {
      const from = parts[++i];
      if (code[0] === "R") entries.push({ path: from, code: " D", deleted: true });
      entries.push({ path, code: "A ", deleted: false });
    } else {
      entries.push({ path, code, deleted: code.includes("D") });
    }
  }
  return entries;
}

/** File content at a revision, or null when it doesn't exist there. */
export async function show(cwd: string, rev: string, path: string): Promise<string | null> {
  const r = await git(cwd, ["show", `${rev}:${path}`]);
  return r.ok ? r.stdout : null;
}

export async function currentBranch(cwd: string): Promise<string> {
  return (await gitOk(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

export async function headSha(cwd: string): Promise<string | null> {
  const r = await git(cwd, ["rev-parse", "HEAD"]);
  return r.ok ? r.stdout.trim() : null;
}

// ---------------------------------------------------------------------------------------------
// Failures, said plainly. A refused push is not "offline", and a person should never have to read
// a stack trace to learn that git doesn't know their name yet.

/** Why a push failed. Only "raced" is worth retrying. */
export type PushFailure = "raced" | "protected" | "denied" | "offline" | "other";

const PROTECTED = /gh006|gh013|protected branch|repository rule|rule violations|hook declined/;
const DENIED = /(?:error:?|http|status)\s*403\b|permission to \S+ denied|permission denied|write access to repository not granted|marked as read only|authentication failed|invalid username or password|could not read username|repository not found|repository '.*' not found|unpack failed|unpacker error|insufficient permission|read-only file system|operation not permitted/;
const RACED = /\[(?:remote )?rejected\]|non-fast-forward|fetch first|stale info|cannot lock ref|failed to update ref|failed to lock|incorrect old value|reference already exists/;
const OFFLINE = /could not resolve host|name or service not known|temporary failure in name resolution|network is unreachable|no route to host|failed to connect|connection (?:was )?(?:timed out|refused|reset|closed)|operation timed out|timed out|unable to access/;

/**
 * Sorts a failed `git push` by its stderr. The order matters: GitHub words a protected branch as
 * "[remote rejected] ... (protected branch hook declined)", which also looks like a lost race.
 */
export function classifyPushFailure(stderr: string, timedOut = false): PushFailure {
  const s = stderr.toLowerCase();
  if (PROTECTED.test(s)) return "protected";
  if (DENIED.test(s)) return "denied";
  if (RACED.test(s)) return "raced";
  if (timedOut || OFFLINE.test(s)) return "offline";
  return "other";
}

/** One plain sentence for a push that will not succeed by trying again. `brainRepo` is "owner/name". */
export function pushFailureMessage(kind: PushFailure, brainRepo: string): string {
  switch (kind) {
    case "protected":
      return `GitHub refused the push because the main branch of ${brainRepo} is protected. Unitas needs teammates to push to that branch directly (people pages, journals, heads-ups, decision numbers). Ask an admin of ${brainRepo} to allow direct pushes to main; nothing is wrong on your machine.`;
    case "denied":
      return `GitHub refused the push: this account has no write access to ${brainRepo}. Ask the owner to add you (https://github.com/${brainRepo}/settings/access), accept the invitation, and check who you are logged in as with: gh auth status`;
    case "offline":
      return "couldn't reach GitHub (offline?). Nothing is lost: it stays in the brain clone on this machine.";
    case "raced":
      return "main kept changing while pushing. Try again in a minute.";
    default:
      return "the push failed.";
  }
}

/**
 * The one line of a failed command's output that says the most: what GitHub answered ("remote: ..."),
 * else the ref line git prints for a refused push, else git's own error. Messages end with this
 * instead of a guess at the reason.
 */
export function gitSaid(output: string): string {
  const lines = output.replace(/\r/g, "").split("\n").map((l) => l.trim()).filter((l) => l && !/^hint:/i.test(l) && !/^To /.test(l));
  const bare = (l: string) => l.replace(/^remote:\s*/i, "").replace(/^(?:error|fatal):\s*/i, "").replace(/^!\s*/, "").replace(/\s+/g, " ").trim();
  const remote = lines.filter((l) => /^remote:/i.test(l)).map(bare).filter(Boolean);
  const line =
    remote.find((l) => /gh\d{3}|denied|not found|invalid|declined|cannot|protected/i.test(l)) ??
    remote[0] ??
    lines.find((l) => l.startsWith("!")) ??
    lines.find((l) => /^(?:fatal|error):/i.test(l)) ??
    lines[0] ??
    "";
  return bare(line) || "git gave no reason";
}

const LOCKED = /cannot lock ref|unable to update local ref|unable to create '[^']*\.lock'|\.lock': file exists|could not lock config file|another git process seems to be running/i;
// A lock file that can't be made because the folder may not be written to (a sandbox, a read-only
// disk) is a different problem: waiting doesn't help, and the command line has its own sentence for it.
const NOT_WRITABLE = /permission denied|read-only file system|operation not permitted/i;
const BUSY = "another git or Unitas command is using the brain clone right now. Wait a moment and run it again";

/**
 * True when a git command failed only because another git command was writing to the same clone at
 * that moment (two sessions sending heads-ups, a save while the background pull runs). Nothing is
 * wrong; trying again a moment later is all it takes.
 */
export function isLockFailure(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? "");
  return LOCKED.test(text) && !NOT_WRITABLE.test(text);
}

/** The lock sentence. When git named the lock file, the line that names it follows: a lock that stays has to be deleted by hand. */
function busyMessage(text: string): string {
  const named = text.split("\n").find((l) => /\.lock/.test(l))?.trim();
  return named ? `${BUSY}; if it keeps happening, a crashed command left a .lock file behind: delete the one the next line names.\n  ${named}` : `${BUSY}.`;
}

/**
 * gitOk for a command that writes to the clone (add, commit, fetch): waits out another command's
 * lock instead of failing on it. Gives up after a few seconds with a plain message, because a lock
 * that stays was left behind by a command that crashed.
 */
export async function gitPatient(cwd: string, args: string[], opts: { timeoutMs?: number; input?: string } = {}, tries = 6): Promise<string> {
  for (let i = 0; ; i++) {
    const r = await git(cwd, args, opts);
    if (r.ok) return r.stdout;
    const said = r.stderr.trim() || r.stdout.trim();
    if (!isLockFailure(said)) throw new Error(`git ${args.join(" ")} failed${r.timedOut ? " (timed out)" : ""}: ${said}`);
    if (i + 1 >= tries) throw new UserError(busyMessage(said));
    await new Promise((resolve) => setTimeout(resolve, 120 * (i + 1) + Math.floor(Math.random() * 120)));
  }
}

/**
 * For the commands that write one line straight to main and keep nothing in the clone (heads-ups,
 * decision numbers): the reason to give the person when a fetch or push failed for good, or null
 * when another try is worth it (a lost race, or another git command holding a lock for a moment).
 */
export function whyStopped(r: GitResult, brainRepo: string, pushing = true): string | null {
  if (isLockFailure(r.stderr)) return null;
  const kind = classifyPushFailure(r.stderr, r.timedOut);
  if (kind === "offline") return "GitHub couldn't be reached (offline?). Try again when you are online.";
  if (!pushing) return `git couldn't get the newest main, and said: ${gitSaid(r.stderr)}`;
  if (kind === "raced") return null;
  if (kind === "protected" || kind === "denied") return `${pushFailureMessage(kind, brainRepo)}\nGitHub said: ${gitSaid(r.stderr)}`;
  return `the push failed, and git said: ${gitSaid(r.stderr)}`;
}

const IDENTITY_HELP = [
  "git doesn't know who you are yet, so nothing can be committed. Run these two lines once (your name, and the e-mail of your GitHub account), then try again:",
  '  git config --global user.name "Your Name"',
  '  git config --global user.email "you@example.com"',
].join("\n");

/** Throws a plain message when git has no user.name or user.email for `dir` (a commit would fail). */
export async function requireIdentity(dir: string): Promise<void> {
  const name = gitSync(dir, ["config", "user.name"])?.trim();
  const email = gitSync(dir, ["config", "user.email"])?.trim();
  if (!name || !email) throw new UserError(IDENTITY_HELP);
}

/**
 * One line for the git failures people actually hit (no identity, a lock, a sandbox that may not
 * write, no network), or null for anything else. The command line prints this instead of a stack trace.
 */
export function friendlyGitError(err: unknown): string | null {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (/author identity unknown|unable to auto-detect email|empty ident name|please tell me who you are/i.test(text)) return IDENTITY_HELP;
  if (/permission denied|read-only file system|operation not permitted/i.test(text) && /\.git\b|\.lock|index|worktree/i.test(text))
    return "the brain clone couldn't be written to. If a coding agent ran this from a sandbox, approve the command when it asks (it writes outside the project folder and uses the network), or run it yourself in a terminal.";
  if (isLockFailure(text) || /index\.lock/i.test(text)) return busyMessage(text);
  if (/could not resolve host|unable to access|failed to connect|network is unreachable|connection (?:timed out|refused|reset)/i.test(text))
    return "couldn't reach GitHub (offline?). Nothing is lost: run it again when you are online.";
  return null;
}
