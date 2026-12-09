// Git through execFile (no shell), so it behaves the same on Windows, macOS and Linux.
import { execFile, execFileSync } from "node:child_process";

export interface GitResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C" };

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
