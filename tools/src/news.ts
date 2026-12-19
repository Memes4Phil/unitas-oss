// What changed in the brain since a commit, for the session brief and for open chats: teammates'
// shared-doc commits, their new journal entries, and the open heads-ups for this person.
import { spawn } from "node:child_process";
import { gitSync } from "./git.ts";
import { agentName, parseJournal, read, type JournalEntry, type Person } from "./brain.ts";
import { classify } from "./validate.ts";
import type { SharedChange } from "./brief.ts";
import { inboxPath, openHeadsUps, type HeadsUp } from "./headsups.ts";

export const SHARED_PATHS = ["brain/CORE.md", "brain/README.md", "brain/decisions", "brain/topics", "brain/glossary.md", "brain/open-questions.md"];

/** Starts `git pull --ff-only` in the background (detached), so the next session or message sees a fresh brain. */
export function backgroundPull(dir: string): void {
  if (process.env.UNITAS_NO_BACKGROUND_PULL === "1") return;
  try {
    const child = spawn("git", ["pull", "--ff-only", "--quiet", "origin", "main"], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    });
    child.unref();
  } catch { /* best effort */ }
}

export const commitExists = (dir: string, sha?: string) => Boolean(sha) && gitSync(dir, ["cat-file", "-e", `${sha}^{commit}`]) !== null;

/**
 * Teammates' commits to shared docs in `range` (e.g. ["abc..HEAD"] or ["--since=7 days ago"]).
 * Left out: the reader's own commits (signed with their brain ID, or made with this clone's git
 * e-mail) and the repository's first commit, which is the template the brain was created from.
 * Without that, day one reported the template and the reader's own setup as news from teammates.
 */
export function sharedChanges(dir: string, range: string[], user: string, people: Person[]): SharedChange[] {
  const log = gitSync(dir, ["log", "--no-merges", "--name-only", "--format=%x1e%s%x1f%an%x1f%(trailers:key=Brain-Agent,valueonly,separator=)%x1f%ae%x1f%P", ...range, "--", ...SHARED_PATHS]) ?? "";
  const ownEmail = (gitSync(dir, ["config", "user.email"]) ?? "").trim().toLowerCase();
  const out: SharedChange[] = [];
  for (const block of log.split("\x1e").map((b) => b.trim()).filter(Boolean)) {
    const [headerLine, ...files] = block.split("\n");
    const [subject, author, agent, email, parents] = headerLine.split("\x1f");
    const id = (agent ?? "").trim();
    if (id && id === user) continue;
    if (ownEmail && (email ?? "").trim().toLowerCase() === ownEmail) continue;
    if (!(parents ?? "").trim()) continue; // no parent: the first commit of the repository
    out.push({ who: id ? agentName(people, id) : author, subject, files: files.filter(Boolean).map((f) => f.replace(/^brain\//, "")) });
  }
  return out;
}

/** Journal lines appended since `fromCommit` (journals are append-only), so a wrong time can't make old entries look new. */
export function newJournalEntries(dir: string, fromCommit: string): JournalEntry[] {
  const changed = gitSync(dir, ["diff", "--name-only", `${fromCommit}..HEAD`, "--", "brain/journal"]) ?? "";
  const entries: JournalEntry[] = [];
  for (const path of changed.split("\n").map((p) => p.trim()).filter(Boolean)) {
    const c = classify(path);
    if (c.kind !== "journal" || !c.owner) continue;
    const before = (gitSync(dir, ["show", `${fromCommit}:${path}`]) ?? "").replace(/\r\n/g, "\n").trimEnd();
    const now = read(dir, path);
    const added = now.startsWith(before) ? now.slice(before.length) : now;
    entries.push(...parseJournal(added, c.owner, path));
  }
  return entries.sort((a, b) => a.stamp.localeCompare(b.stamp));
}

/**
 * Open heads-ups for `user`. Read from origin/main when it is there: a background pull fetches it even when
 * local edits stop the merge, so heads-ups arrive while the working tree is behind.
 */
export function headsUpsFor(dir: string, user: string): HeadsUp[] {
  const path = inboxPath(user);
  const remote = gitSync(dir, ["show", `origin/main:${path}`]);
  return openHeadsUps(remote ?? read(dir, path));
}
