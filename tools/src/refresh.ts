// Brain proposals that conflict with main only because both sides added History lines (or both
// changed `updated_by`) are fixed mechanically: main is merged into the proposal branch, those
// conflicts keep both sides, and the merge is pushed to the branch. Anything else stays for a
// person. Merging (not rebasing) means no force-push: the proposer's own commits stay as they are.
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { git, gitOk, show } from "./git.ts";
import { loadConfig } from "./config.ts";
import { validateFile, formatIssues } from "./validate.ts";

const START = /^<{7}(?: |$)/;
const BASE = /^\|{7}(?: |$)/;
const MID = /^={7}$/;
const END = /^>{7}(?: |$)/;
const HISTORY_LINE = /^- (\d{4}-\d{2}-\d{2}) · [^·]+ · .+$/;

/**
 * One conflict hunk (diff3 style, "ours" = the proposal, "theirs" = main), or null when a person has
 * to decide. History hunks keep every line from both sides; base lines may not have been removed.
 */
export function resolveHunk(ours: string[], base: string[] | null, theirs: string[], inHistory: boolean): string[] | null {
  if (base === null) return null; // without the common version we can't tell additions from edits
  const all = [...ours, ...base, ...theirs];
  if (inHistory && all.every((l) => !l.trim() || HISTORY_LINE.test(l))) {
    const nb = (xs: string[]) => xs.filter((l) => l.trim());
    const [o, b, t] = [nb(ours), nb(base), nb(theirs)];
    if (b.some((l) => !o.includes(l) || !t.includes(l))) return null; // a side removed a line
    const added: string[] = [];
    for (const l of [...t, ...o]) if (!b.includes(l) && !added.includes(l)) added.push(l);
    // Keep dates in order; on the same day main's lines (merged first) come first.
    const date = (l: string) => HISTORY_LINE.exec(l)?.[1] ?? "";
    const sorted = added.map((l, i) => ({ l, i })).sort((x, y) => date(x.l).localeCompare(date(y.l)) || x.i - y.i).map((x) => x.l);
    const trailing = ours.length && !ours[ours.length - 1].trim() ? [""] : [];
    return [...b, ...sorted, ...trailing];
  }
  // Both sides re-signed the frontmatter: the proposal's edit is the newer one.
  const signed = (xs: string[]) => xs.length === 1 && /^updated_by: /.test(xs[0]);
  if (signed(ours) && signed(theirs) && base.every((l) => /^updated_by: /.test(l))) return ours;
  return null;
}

/** Resolves what it can in a file with conflict markers; `left` counts the hunks a person must do. */
export function resolveConflicts(text: string): { text: string; left: number; fixed: number } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let left = 0;
  let fixed = 0;
  let inHistory = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!START.test(line)) {
      out.push(line);
      if (/^## History\s*$/.test(line)) inHistory = true;
      else if (/^#{1,2} /.test(line)) inHistory = false;
      continue;
    }
    const ours: string[] = [];
    const theirs: string[] = [];
    let base: string[] | null = null;
    let part = ours;
    let j = i + 1;
    for (; j < lines.length && !END.test(lines[j]); j++) {
      if (BASE.test(lines[j])) part = base = [];
      else if (MID.test(lines[j])) part = theirs;
      else part.push(lines[j]);
    }
    const resolved = j < lines.length ? resolveHunk(ours, base, theirs, inHistory) : null;
    if (resolved) {
      out.push(...resolved);
      fixed++;
    } else {
      out.push(...lines.slice(i, j + 1));
      left++;
    }
    i = j;
  }
  return { text: out.join("\n"), left, fixed };
}

export type RefreshOutcome =
  | { state: "clean" } // merges with main without conflicts: nothing to do
  | { state: "fixed"; files: string[] }
  | { state: "left"; files: string[]; why: string }
  | { state: "skipped"; why: string };

/** Merge main into one proposal branch and push it, if every conflict is a History one. */
export async function refreshBranch(dir: string, branch: string, user: string): Promise<RefreshOutcome> {
  await gitOk(dir, ["fetch", "--quiet", "origin", "main", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeoutMs: 30_000 });
  const changed = (await gitOk(dir, ["diff", "--name-only", `origin/main...origin/${branch}`])).split("\n").filter(Boolean);
  if (changed.some((p) => !p.startsWith("brain/"))) return { state: "skipped", why: "it changes more than brain/ content; code changes need a person" };

  const tmp = mkdtempSync(join(tmpdir(), "unitas-refresh-"));
  const wt = join(tmp, "wt");
  try {
    await gitOk(dir, ["worktree", "add", "--quiet", "--detach", wt, `origin/${branch}`]);
    const merge = await git(wt, ["-c", "merge.conflictStyle=diff3", "merge", "--no-edit", "--no-ff", "--quiet", "origin/main"]);
    if (merge.ok) return { state: "clean" };
    const conflicted = (await gitOk(wt, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
    if (!conflicted.length) return { state: "left", files: [], why: merge.stderr.trim().split("\n")[0] };
    const config = loadConfig(dir);
    const stuck: string[] = [];
    for (const path of conflicted) {
      const r = resolveConflicts(readFileSync(join(wt, path), "utf8"));
      if (r.left || !path.startsWith("brain/")) { stuck.push(path); continue; }
      const issues = validateFile(path, r.text, { caps: config.caps, old: await show(dir, `origin/${branch}`, path) });
      if (issues.length) { stuck.push(`${path} (after merging: ${formatIssues(issues).trim()})`); continue; }
      writeFileSync(join(wt, path), r.text);
    }
    if (stuck.length) return { state: "left", files: stuck, why: "conflicts outside History lines" };
    await gitOk(wt, ["add", "--", ...conflicted]);
    await gitOk(wt, ["commit", "--quiet", "--no-edit", "-m", `Merge main into ${branch}: kept both sides' History lines`, "-m", `Brain-Agent: ${user}`]);
    const push = await git(wt, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], { timeoutMs: 30_000 });
    if (!push.ok) return { state: "left", files: conflicted, why: `push failed (did its author just push?): ${push.stderr.trim().split("\n")[0]}` };
    return { state: "fixed", files: conflicted };
  } finally {
    await git(wt, ["merge", "--abort"]);
    await git(dir, ["worktree", "remove", "--force", wt]);
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * What to do about a proposal that stays in conflict. No tool can pick between two people's wording,
 * so the way out is to make the edit again on today's main; "needs a person" alone left people stuck.
 */
function nextStep(branch: string, why: string): string {
  if (why.startsWith("push failed")) return "Run refresh again in a moment.";
  return `To move on: make the edit again on the current main, save it as a new proposal, and close the old pull request (branch ${branch}).`;
}

function gh(args: string[], cwd: string): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile("gh", args, { cwd, timeout: 30_000, windowsHide: true }, (e, out, err) => resolve({ ok: !e, out: String(out), err: String(err) }));
  });
}

export interface RefreshOptions {
  dir: string;
  user: string;
  all?: boolean; // everyone's proposals (reviewers), not only the user's own
  branches?: string[]; // these branches, without asking GitHub
  log?: (s: string) => void;
}

/** Finds conflicting brain proposals and fixes the History-only ones. Returns one line per branch. */
export async function refreshProposals(opts: RefreshOptions): Promise<string[]> {
  const { dir, user } = opts;
  const log = opts.log ?? ((s: string) => process.stdout.write(s + "\n"));
  let branches = opts.branches ?? [];
  if (!opts.branches) {
    const config = loadConfig(dir);
    // Only ask GitHub when this clone really is the brain repo (never act on another repo's PRs).
    const url = (await git(dir, ["remote", "get-url", "origin"])).stdout.trim().toLowerCase();
    if (!url.includes(config.brainRepo.toLowerCase())) return [];
    const r = await gh(["pr", "list", "--repo", config.brainRepo, "--state", "open", "--json", "headRefName,mergeable,isCrossRepository", "--limit", "50"], dir);
    if (!r.ok) throw new Error(`gh pr list failed: ${r.err.trim().split("\n")[0] || "is gh installed and logged in?"}`);
    const prs = JSON.parse(r.out) as { headRefName: string; mergeable: string; isCrossRepository: boolean }[];
    branches = prs
      .filter((p) => !p.isCrossRepository && p.mergeable === "CONFLICTING")
      .map((p) => p.headRefName)
      .filter((b) => opts.all || b.startsWith(`${user}/`));
  }
  const lines: string[] = [];
  for (const b of branches) {
    let line: string;
    try {
      const o = await refreshBranch(dir, b, user);
      line =
        o.state === "fixed" ? `${b}: fixed the History conflicts in ${o.files.join(", ")} (merged main into it)`
        : o.state === "clean" ? `${b}: no conflicts with main`
        : o.state === "skipped" ? `${b}: left alone, ${o.why}`
        : `${b}: needs a person (${o.why})${o.files.length ? `: ${o.files.join(", ")}` : ""}. ${nextStep(b, o.why)}`;
    } catch (err) {
      line = `${b}: couldn't check (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`;
    }
    lines.push(line);
    log(line);
  }
  return lines;
}
