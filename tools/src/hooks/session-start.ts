// SessionStart hook: update the brain clone (fast-forward only), then inject the brief.
// Must never block or fail a session: every problem becomes a warning line in the brief.
//
// The work is in sessionBrief(), which returns text and prints nothing. The hook's run() wraps that
// text in the JSON Claude Code expects; the command line (`unitas.mjs brief`) prints it as it is, so
// an agent without hooks gets the same session start.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, gitSync } from "../git.ts";
import { loadConfig, readState, writeState, localStamp, brainDir, notInitialised } from "../config.ts";
import { buildBrief, buildUpdate, hasNews } from "../brief.ts";
import { loadPeople, agentName } from "../brain.ts";
import { isProjectRepo } from "../project.ts";
import { backgroundPull, commitExists as exists, sharedChanges as teamChanges, newJournalEntries, headsUpsFor } from "../news.ts";
import { headsUpNote } from "../headsups.ts";

interface HookInput {
  session_id?: string;
  cwd?: string;
  source?: string; // startup | resume | clear | compact | fork
}

function samePathPrefix(child: string, parent: string): boolean {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p + "/");
}

const PULL_TIMEOUT_MS = Number(process.env.UNITAS_PULL_TIMEOUT_MS ?? 3500);

function pluginVersion(root: string): string {
  try {
    return (JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")) as { version?: string }).version ?? "";
  } catch {
    return "";
  }
}

export interface SessionBriefOptions {
  /** The folder the session works in. */
  cwd: string;
  /** Brain ID of the person the agent works for. */
  user: string;
  /** The brain clone. Default: TEAM_BRAIN_DIR, or the clone this code runs from. */
  dir?: string;
  sessionId?: string;
  /** startup | resume | clear | compact | fork. Default: startup. */
  source?: string;
  /** The installed plugin's folder, to notice an outdated plugin (Claude Code only). */
  pluginRoot?: string;
  /** The agent's name when it is known ("Claude" from the hook). Without it the brief asks the agent to sign with its own name. */
  agent?: string;
}

export interface SessionBrief {
  /** What the agent reads. Empty when there is nothing to add: another folder, or a resumed session without news. */
  text: string;
  /** One line for the person ("Unitas brief loaded: ..."), or empty. */
  status: string;
  /** Set when `cwd` is neither the project nor the brain clone: one sentence that says so. Nothing was pulled or written. */
  elsewhere?: string;
}

/**
 * One session start, for every agent: pull the brain, collect warnings, heads-ups and what is new
 * since the last session, and remember that this session has seen it. Returns the text; never prints.
 */
export async function sessionBrief(opts: SessionBriefOptions): Promise<SessionBrief> {
  const { cwd, user } = opts;
  const dir = opts.dir ?? brainDir();
  const config = loadConfig(dir);
  const cli = join(dir, "tools", "unitas.mjs").replace(/\\/g, "/");

  // Only brief sessions in the project repo or the brain clone itself. Anywhere else nothing from
  // the brain is shown, pulled or remembered: the hook stays silent, the command line says why.
  if (!samePathPrefix(cwd, dir) && !isProjectRepo(cwd, config)) {
    const elsewhere = notInitialised(config)
      ? `This brain is not set up yet (unitas.config.json still names the template's placeholder repos). Run: node "${cli}" init`
      : `This folder is not a clone of ${config.project.repo} (none of its git remotes ends in ${config.project.repo}), so there is no team brief here.`;
    return { text: "", status: "", elsewhere };
  }

  const warnings: string[] = [];
  const branch = gitSync(dir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  if (branch && branch !== "main") {
    warnings.push(`The brain clone is on branch "${branch}", not main, so it wasn't updated. Switch back: git -C "${dir}" switch main`);
  } else {
    // A pull over HTTPS takes ~2.3 s on Windows even when nothing changed (Git Credential Manager
    // starts every time), so allow 3.5 s. The hook's own timeout in hooks.json is 5 s.
    const pull = await git(dir, ["pull", "--ff-only", "--quiet", "origin", "main"], { timeoutMs: PULL_TIMEOUT_MS });
    if (!pull.ok) {
      const last = gitSync(dir, ["log", "-1", "--format=%cd", "--date=format:%Y-%m-%d %H:%M"])?.trim() ?? "unknown";
      if (pull.timedOut) {
        // Finish the update in the background, so the next session is fresh.
        backgroundPull(dir);
        warnings.push(`GitHub was slow to answer, so this brief uses the local brain clone (last change ${last}); it is updating in the background. Run /unitas:team later for the newest entries.`);
      } else if (/could not resolve|unable to access|network|connection/i.test(pull.stderr)) warnings.push(`Couldn't reach GitHub; using the local brain clone (last change ${last}).`);
      else if (/not possible to fast-forward|diverg/i.test(pull.stderr)) warnings.push(`The brain clone has local commits that aren't on main yet. Run the save command to push them.`);
      else warnings.push(`The brain clone couldn't be updated (${pull.stderr.trim().split("\n")[0]}); using it as it is (last change ${last}).`);
    }
  }
  const unpushed = Number(gitSync(dir, ["rev-list", "--count", "origin/main..HEAD"])?.trim() ?? "0");
  if (unpushed > 0) warnings.push(`${unpushed} brain commit(s) on this machine aren't pushed yet. Run the save command to push them.`);
  if (notInitialised(config)) warnings.push(`unitas.config.json still names the template's placeholder repos, so saving can't open pull requests and the project isn't recognised. Run: node "${cli}" init`);

  if (opts.pluginRoot) {
    const installed = pluginVersion(opts.pluginRoot);
    const latest = pluginVersion(join(dir, "integration"));
    if (installed && latest && installed !== latest)
      warnings.push(`The Unitas plugin is out of date (${installed} installed, ${latest} in the brain). Tell your person to run: claude plugin marketplace update unitas, then claude plugin update unitas@unitas, and restart.`);
  }

  const state = readState();
  const people = loadPeople(dir);
  const source = opts.source ?? "startup";
  const commitExists = (sha?: string) => exists(dir, sha);

  // A resumed session already has the full brief in its conversation: send only what's new since then.
  const session = opts.sessionId ? state.sessions?.[opts.sessionId] : undefined;
  const isUpdate = source === "resume" && Boolean(session?.briefAt) && commitExists(session?.briefCommit);
  const fromCommit = isUpdate ? session?.briefCommit : state.lastSeenCommit;
  const sinceAt = isUpdate ? session?.briefAt : state.lastSeenAt;

  // Shared-doc commits by teammates since then.
  const range = commitExists(fromCommit) ? [`${fromCommit}..HEAD`] : [`--since=${config.brief.firstSessionDays} days ago`];
  const sharedChanges = teamChanges(dir, range, user, people);

  // Open heads-ups for this person. A resumed chat already has the ones shown in it; those come back once a day.
  const remindMs = (config.headsUps?.remindHours ?? 24) * 3600_000;
  const shownAt = session?.headsUps ?? {};
  const forYou = headsUpsFor(dir, user).filter((h) => !isUpdate || !shownAt[h.id] || Date.now() - Date.parse(shownAt[h.id]) > remindMs);

  const saveCommand = `node "${cli}" save`;
  const doneCommand = `node "${cli}" done`;
  // Teammates' new journal entries: the lines appended since that commit (journals are append-only),
  // so a wrong or future time written in an entry can't make it look new again.
  const journal = commitExists(fromCommit) ? newJournalEntries(dir, fromCommit as string) : undefined;
  const briefInput = { root: dir, user, config, lastSeenAt: sinceAt, warnings, sharedChanges, saveCommand, people, journal, journalIsNew: Boolean(journal), forYou, doneCommand, agent: opts.agent };
  const text = isUpdate ? (hasNews(briefInput) ? buildUpdate(briefInput) : "") : buildBrief(briefInput);

  const now = localStamp();
  const head = gitSync(dir, ["rev-parse", "HEAD"])?.trim();
  if (source === "startup" || source === "clear") {
    state.lastSeenAt = now;
    state.lastSeenCommit = head ?? state.lastSeenCommit;
  }
  if (opts.sessionId) {
    state.sessions = state.sessions ?? {};
    const s = (state.sessions[opts.sessionId] = state.sessions[opts.sessionId] ?? { startedAt: new Date().toISOString() });
    s.briefAt = now;
    s.briefCommit = head ?? s.briefCommit;
    s.lastActiveAt = new Date().toISOString();
    // After a compaction or /clear the topics and heads-ups handed over earlier are gone from the conversation.
    if (source === "compact" || source === "clear") s.topics = [];
    if (source !== "resume") s.headsUps = {};
    if (text) for (const h of forYou) (s.headsUps ??= {})[h.id] = new Date().toISOString();
  }
  try {
    writeState(state);
  } catch { /* read-only home: the brief still works */ }

  if (!text) return { text: "", status: "" }; // resumed, and nothing changed: add nothing to the conversation
  const forYouNote = forYou.length ? ` · ${headsUpNote(forYou.length, forYou.map((h) => agentName(people, h.from)))}` : "";
  let status = "";
  if (source === "startup") {
    const n = (text.match(/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · /gm) ?? []).length + sharedChanges.length;
    status = `Unitas brief loaded${n ? `: ${n} update(s) from teammates` : ""}${forYouNote}${warnings.length ? ` · ${warnings.length} warning(s)` : ""}`;
  } else if (forYouNote) status = `Unitas${forYouNote}`;
  return { text, status };
}

/**
 * The hook itself. Installed plugins call exactly this, with exactly these arguments, and read the
 * JSON it prints: keep both as they are. The hook is Claude Code's, so entries are signed as Claude.
 */
export async function run({ stdin, pluginRoot }: { stdin: string; pluginRoot: string }): Promise<void> {
  let input: HookInput = {};
  try {
    input = JSON.parse(stdin || "{}") as HookInput;
  } catch { /* keep defaults */ }
  const brief = await sessionBrief({
    cwd: input.cwd ?? process.cwd(),
    user: (process.env.TEAM_BRAIN_USER ?? "").trim().toLowerCase(),
    sessionId: input.session_id,
    source: input.source,
    pluginRoot,
    agent: "Claude",
  });
  if (!brief.text) return; // another folder, or nothing new: stay silent
  const out: Record<string, unknown> = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: brief.text } };
  if (brief.status) out.systemMessage = brief.status;
  process.stdout.write(JSON.stringify(out));
}
