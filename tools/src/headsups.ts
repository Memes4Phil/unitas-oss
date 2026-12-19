// Heads-ups: one teammate's agent tells another person something they have to act on ("Erin's PR
// adds V2 and V3 migrations: rename yours to V4"). Each person has an inbox, brain/inbox/<id>.md,
// append-only and written straight to main (like the decision ledger), so it arrives without review.
// The recipient's agent sees open heads-ups in the session brief and, in long-running chats, with
// the next message (hooks/user-prompt-submit.ts). Done lines close them.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { git, gitOk, gitSaid, whyStopped, isLockFailure, requireIdentity } from "./git.ts";
import { loadConfig, localStamp, UserError } from "./config.ts";
import { loadPeople, agentName, displayName, type Person } from "./brain.ts";
import { validateFile, formatIssues } from "./validate.ts";

export const inboxPath = (id: string) => `brain/inbox/${id}.md`;

const ID = "[a-z][a-z0-9-]{0,30}";
export const HEADSUP_LINE = new RegExp(`^- (H-\\d{4}) · (\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) · (${ID}) · (.+)$`);
export const DONE_LINE = new RegExp(`^- done (H-\\d{4}) · (\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}) · (${ID})$`);
const MAX_TEXT = 500;

export interface HeadsUp {
  id: string; // H-0001
  stamp: string; // local "YYYY-MM-DD HH:MM"
  from: string; // brain ID of the sender
  text: string;
  done?: { stamp: string; by: string };
}

export function parseInbox(text: string): HeadsUp[] {
  const items = new Map<string, HeadsUp>();
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    let m = HEADSUP_LINE.exec(line);
    if (m) {
      items.set(m[1], { id: m[1], stamp: m[2], from: m[3], text: m[4] });
      continue;
    }
    m = DONE_LINE.exec(line);
    if (m && items.has(m[1])) items.get(m[1])!.done = { stamp: m[2], by: m[3] };
  }
  return [...items.values()];
}

export const openHeadsUps = (text: string) => parseInbox(text).filter((h) => !h.done);

/** Problems in an inbox file: bad lines, ids out of order, done lines for unknown ids, old lines changed. */
export function inboxIssues(text: string, old: string | null | undefined): string[] {
  const norm = (s: string) => s.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const t = norm(text);
  const issues: string[] = [];
  const seen = new Set<string>();
  let last = 0;
  for (const line of t.split("\n")) {
    if (!line.startsWith("- ")) continue;
    const h = HEADSUP_LINE.exec(line);
    if (h) {
      const n = Number(h[1].slice(2));
      if (n <= last) issues.push(`${h[1]} comes after H-${String(last).padStart(4, "0")}; numbers only go up`);
      last = n;
      seen.add(h[1]);
      continue;
    }
    const d = DONE_LINE.exec(line);
    if (d) {
      if (!seen.has(d[1])) issues.push(`"done ${d[1]}" refers to a heads-up that isn't above it`);
      continue;
    }
    issues.push(`inbox lines look like "- H-0001 · 2026-12-04 09:40 · alice · what" or "- done H-0001 · 2026-12-04 10:02 · bob", not: ${line.slice(0, 60)}`);
  }
  if (old != null && !t.startsWith(norm(old).trimEnd())) issues.push("inboxes are append-only: send heads-ups with the tell command and close them with done, never edit old lines");
  return issues;
}

function header(people: Person[], id: string): string {
  return [
    `# Heads-ups for ${displayName(people, id)}`,
    "",
    "Things teammates' agents need this person to know or do. Written only by the `tell` and `done` commands",
    "(straight to main, append-only). Shown in the person's session brief and, in open chats, with the next message.",
    "",
  ].join("\n");
}

/**
 * Append to one brain file on main, in a temporary worktree. Tries again when someone else pushed in
 * between, or when another git command in this clone held a lock for a moment (a parallel session,
 * the background pull). Stops at once, with the reason, when trying again can't help: a protected
 * main, no write access, no connection.
 */
async function appendOnMain(dir: string, path: string, change: (old: string | null) => string, message: string, user: string, tries = 8): Promise<string> {
  await requireIdentity(dir);
  const repo = loadConfig(dir).brainRepo;
  let said = "";
  let busy = false;
  for (let i = 0; i < tries; i++) {
    const tmp = mkdtempSync(join(tmpdir(), "unitas-inbox-"));
    const wt = join(tmp, "wt");
    try {
      const fetched = await git(dir, ["fetch", "--quiet", "origin", "main"], { timeoutMs: 20_000 });
      if (!fetched.ok) {
        const stop = whyStopped(fetched, repo, false);
        if (stop) throw new UserError(`couldn't send it: ${stop}`);
        throw new Error(fetched.stderr); // a lock: handled below
      }
      await gitOk(dir, ["worktree", "add", "--quiet", "--detach", wt, "origin/main"]);
      const file = join(wt, path);
      const old = existsSync(file) ? readFileSync(file, "utf8").replace(/\r\n/g, "\n") : null;
      const text = change(old);
      const issues = validateFile(path, text, { caps: loadConfig(wt).caps, old });
      if (issues.length) throw new UserError(`nothing was sent:\n${formatIssues(issues)}`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      await gitOk(wt, ["add", "--", path]);
      await gitOk(wt, ["commit", "--quiet", "-m", message.slice(0, 120), "-m", `Brain-Agent: ${user}`]);
      const push = await git(wt, ["push", "--quiet", "origin", "HEAD:main"], { timeoutMs: 30_000 });
      if (push.ok) {
        await git(dir, ["fetch", "--quiet", "origin", "main"]);
        await git(dir, ["merge", "--ff-only", "--quiet", "origin/main"]);
        return text;
      }
      const stop = whyStopped(push, repo);
      if (stop) throw new UserError(`couldn't send it: ${stop}`);
      said = gitSaid(push.stderr);
      busy = false;
    } catch (err) {
      // Another git command in this clone held a lock for a moment: the next round tries again.
      if (err instanceof UserError || !isLockFailure(err)) throw err;
      busy = true;
    } finally {
      await git(dir, ["worktree", "remove", "--force", wt]);
      rmSync(tmp, { recursive: true, force: true });
    }
    await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 500 * (i + 1))));
  }
  throw new UserError(
    busy
      ? "couldn't send it: another git or Unitas command kept using the brain clone. Try again in a moment."
      : `couldn't send it: main kept changing, or GitHub keeps refusing the push (it last said: ${said}). Try again in a minute.`,
  );
}

export interface TellOptions {
  dir: string;
  user: string; // sender
  to: string; // recipient's brain ID
  text: string;
}

/** Sends a heads-up; returns its id (H-NNNN, counted per inbox). */
export async function tell(opts: TellOptions): Promise<string> {
  const people = loadPeople(opts.dir);
  const to = opts.to.trim().toLowerCase();
  if (!people.some((p) => p.id === to)) throw new UserError(`"${to}" isn't a brain ID; use one of: ${people.map((p) => p.id).join(", ")}`);
  const text = opts.text.replace(/\s+/g, " ").trim();
  if (!text) throw new UserError('say what they need to know or do: tell bob "Erin\'s PR adds V2 and V3: rename yours to V4"');
  if (text.length > MAX_TEXT) throw new UserError(`keep it under ${MAX_TEXT} characters; point to the PR, topic or file for the detail`);
  let id = "";
  await appendOnMain(
    opts.dir,
    inboxPath(to),
    (old) => {
      const items = parseInbox(old ?? "");
      const n = items.reduce((m, h) => Math.max(m, Number(h.id.slice(2))), 0) + 1;
      id = `H-${String(n).padStart(4, "0")}`;
      return `${(old ?? header(people, to)).trimEnd()}\n- ${id} · ${localStamp()} · ${opts.user} · ${text}\n`;
    },
    `${opts.user}: heads-up for ${to}: ${text}`,
    opts.user,
  );
  return id;
}

/** Closes a heads-up in someone's inbox (by default your own). */
export async function done(opts: { dir: string; user: string; id: string; inbox?: string }): Promise<void> {
  const owner = (opts.inbox ?? opts.user).trim().toLowerCase();
  const id = opts.id.trim().toUpperCase().replace(/^H-?/, "H-");
  if (!/^H-\d{4}$/.test(id)) throw new UserError(`"${opts.id}" isn't a heads-up id like H-0003`);
  await appendOnMain(
    opts.dir,
    inboxPath(owner),
    (old) => {
      const item = parseInbox(old ?? "").find((h) => h.id === id);
      if (!item) throw new UserError(`${owner}'s inbox has no ${id}`);
      if (item.done) throw new UserError(`${id} is already done (${item.done.stamp}, ${item.done.by})`);
      return `${(old ?? "").trimEnd()}\n- done ${id} · ${localStamp()} · ${opts.user}\n`;
    },
    `${opts.user}: heads-up ${id} for ${owner} done`,
    opts.user,
  );
}

/** "2 heads-ups for you (from Alice's agent, Erin's agent)" */
export function headsUpNote(n: number, from: string[]): string {
  return `${n} heads-up${n === 1 ? "" : "s"} for you (from ${[...new Set(from)].join(", ")})`;
}

/** The "For you" section of the brief and the per-message update. */
export function forYouSection(items: HeadsUp[], people: Person[], doneCommand: string): string {
  if (!items.length) return "";
  return [
    `## For you: ${items.length} open heads-up${items.length === 1 ? "" : "s"} from teammates`,
    ...items.map((h) => `- ${h.id} · ${h.stamp} · from ${agentName(people, h.from)}: ${h.text}`),
    `Close one when it's handled: ${doneCommand} H-NNNN`,
  ].join("\n");
}
