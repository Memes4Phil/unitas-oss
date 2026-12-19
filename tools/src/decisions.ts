// Decision numbers without clashes. Several people deciding at once used to pick the same "next
// number" (Q-0010). Now a number is reserved first: one line appended to brain/decisions/numbers.md
// and pushed straight to main. A push either lands on the newest main or is rejected, so two
// people can never get the same number. The agent then uses that number in the brain decision file
// (through review, as before) and in the project's docs/decisions.md.
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitOk, gitSync, gitSaid, whyStopped, isLockFailure, requireIdentity } from "./git.ts";
import { loadConfig, localStamp, UserError } from "./config.ts";
import { validateFile, formatIssues } from "./validate.ts";

export const LEDGER = "brain/decisions/numbers.md";
export const LEDGER_LINE = /^- (\d{4}) · (\d{4}-\d{2}-\d{2}) · ([a-z][a-z0-9-]{0,30}) · (.+)$/;

const HEADER = [
  "# Decision numbers",
  "",
  "Handed out by `node tools/unitas.mjs decision-number \"<title>\"`, one line per number, in order. Append-only and written",
  "only by that command (straight to main, so two people never get the same number). Use the number in",
  "`decisions/NNNN-<slug>.md` and in the project's `docs/decisions.md`. A number whose decision is dropped stays unused.",
  "",
].join("\n");

export interface LedgerEntry {
  num: number;
  date: string;
  who: string;
  title: string;
}

export function parseLedger(text: string): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = LEDGER_LINE.exec(line);
    if (m) out.push({ num: Number(m[1]), date: m[2], who: m[3], title: m[4] });
  }
  return out;
}

/** Problems in the ledger: bad lines, numbers out of order, or old lines changed. */
export function ledgerIssues(text: string, old: string | null | undefined): string[] {
  const issues: string[] = [];
  const norm = (s: string) => s.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const t = norm(text);
  let last = 0;
  t.split("\n").forEach((line) => {
    if (!line.startsWith("- ")) return;
    const m = LEDGER_LINE.exec(line);
    if (!m) issues.push(`ledger lines look like "- 0032 · 2026-12-03 · alice · title", not: ${line.slice(0, 60)}`);
    else {
      const n = Number(m[1]);
      if (n <= last) issues.push(`number ${m[1]} comes after ${String(last).padStart(4, "0")}; numbers only go up`);
      last = n;
    }
  });
  if (old != null && !t.startsWith(norm(old).trimEnd())) issues.push("the decision ledger is append-only: reserve numbers with the decision-number command, never edit old lines");
  return issues;
}

/** Highest row number in the project's decision log (a markdown table: "| 31 | ... |"). */
export function maxProjectNumber(text: string): number {
  let max = 0;
  for (const m of text.matchAll(/^\|\s*(\d{1,4})\s*\|/gm)) max = Math.max(max, Number(m[1]));
  return max;
}

function maxFileNumber(dir: string): number {
  const d = join(dir, "brain", "decisions");
  if (!existsSync(d)) return 0;
  let max = 0;
  for (const f of readdirSync(d)) {
    const m = /^(\d{4})-/.exec(f);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/** The project's decision log, newest of the working tree and origin/<default branch>. */
function projectMax(projectDir: string | undefined, logPath: string, branch: string): number {
  if (!projectDir) return 0;
  let max = 0;
  const local = join(projectDir, logPath);
  if (existsSync(local)) max = maxProjectNumber(readFileSync(local, "utf8"));
  const remote = gitSync(projectDir, ["show", `origin/${branch}:${logPath}`]);
  if (remote) max = Math.max(max, maxProjectNumber(remote));
  return max;
}

export function nextNumber(ledger: LedgerEntry[], fileMax: number, projMax: number, first: number): number {
  const ledgerMax = ledger.reduce((m, e) => Math.max(m, e.num), 0);
  return Math.max(first - 1, ledgerMax, fileMax, projMax) + 1;
}

export interface ReserveOptions {
  dir: string;
  user: string;
  title: string;
  projectDir?: string;
  log?: (s: string) => void;
}

/** Reserve the next decision number on main. Retries when someone else pushed in between. */
export async function reserveDecision(opts: ReserveOptions, tries = 8): Promise<number> {
  const { dir, user } = opts;
  const title = opts.title.replace(/\s+/g, " ").trim();
  if (!title) throw new UserError('give the decision a short title: decision-number "Keep version 0.1.0 until the pilot"');
  if (title.length > 120) throw new UserError("keep the title under 120 characters; the decision file holds the detail");
  const config = loadConfig(dir);
  const first = config.decisions?.firstNumber ?? 1;
  const projMax = projectMax(opts.projectDir, config.decisions?.projectLog ?? "docs/decisions.md", config.project.defaultBranch);

  await requireIdentity(dir);
  let said = "";
  let busy = false;
  for (let i = 0; i < tries; i++) {
    const tmp = mkdtempSync(join(tmpdir(), "unitas-num-"));
    const wt = join(tmp, "wt");
    try {
      const fetched = await git(dir, ["fetch", "--quiet", "origin", "main"], { timeoutMs: 20_000 });
      if (!fetched.ok) {
        const stop = whyStopped(fetched, config.brainRepo, false);
        if (stop) throw new UserError(`couldn't reserve a number: ${stop}`);
        throw new Error(fetched.stderr); // a lock: handled below
      }
      await gitOk(dir, ["worktree", "add", "--quiet", "--detach", wt, "origin/main"]);
      const path = join(wt, LEDGER);
      const old = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : null;
      const num = nextNumber(parseLedger(old ?? ""), maxFileNumber(wt), projMax, first);
      const nnnn = String(num).padStart(4, "0");
      const text = `${(old ?? HEADER).trimEnd()}\n- ${nnnn} · ${localStamp().slice(0, 10)} · ${user} · ${title}\n`;
      const issues = validateFile(LEDGER, text, { caps: config.caps, old });
      if (issues.length) throw new UserError(`the number wasn't reserved:\n${formatIssues(issues)}`);
      writeFileSync(path, text);
      await gitOk(wt, ["add", "--", LEDGER]);
      await gitOk(wt, ["commit", "--quiet", "-m", `${user}: decision number ${nnnn}: ${title}`.slice(0, 120), "-m", `Brain-Agent: ${user}`]);
      const push = await git(wt, ["push", "--quiet", "origin", "HEAD:main"], { timeoutMs: 30_000 });
      if (push.ok) {
        // Bring the clone's main along when that is a plain fast-forward; otherwise the next pull does it.
        await git(dir, ["fetch", "--quiet", "origin", "main"]);
        await git(dir, ["merge", "--ff-only", "--quiet", "origin/main"]);
        return num;
      }
      // A protected main, no write access or no connection won't change by trying again; a lost race will.
      const stop = whyStopped(push, config.brainRepo);
      if (stop) throw new UserError(`couldn't reserve a number: ${stop}`);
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
      ? "couldn't reserve a number: another git or Unitas command kept using the brain clone. Try again in a moment."
      : `couldn't reserve a number: main kept changing, or GitHub keeps refusing the push (it last said: ${said}). Try again in a minute.`,
  );
}

/**
 * Decision files numbered from config.decisions.firstNumber on must have their number in the ledger
 * (`ledgerText`: the newest ledger, e.g. from origin/main). Older numbers came from docs/decisions.md.
 */
export function unreservedDecisions(paths: string[], ledgerText: string, first: number): string[] {
  const reserved = new Set(parseLedger(ledgerText).map((e) => e.num));
  return paths.filter((p) => {
    const m = /^brain\/decisions\/(\d{4})-/.exec(p.replace(/\\/g, "/"));
    return m && Number(m[1]) >= first && !reserved.has(Number(m[1]));
  });
}
