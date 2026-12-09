// SessionStart hook: update the brain clone (fast-forward only), then inject the brief.
// Must never block or fail a session: every problem becomes a warning line in the brief.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, gitSync } from "../git.ts";
import { loadConfig, readState, writeState, localStamp, brainDir, notInitialised } from "../config.ts";
import { buildBrief, buildUpdate, hasNews } from "../brief.ts";
import { loadPeople, agentName } from "../brain.ts";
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

export async function run({ stdin, pluginRoot }: { stdin: string; pluginRoot: string }): Promise<void> {
  let input: HookInput = {};
  try {
    input = JSON.parse(stdin || "{}") as HookInput;
  } catch { /* keep defaults */ }
  const cwd = input.cwd ?? process.cwd();
  const dir = brainDir();
  const user = (process.env.TEAM_BRAIN_USER ?? "").trim().toLowerCase();
  const config = loadConfig(dir);

  // Only brief sessions in the project repo or the brain clone itself.
  const inBrain = samePathPrefix(cwd, dir);
  const remotes = inBrain ? "" : gitSync(cwd, ["remote", "-v"], 1000) ?? "";
  if (!inBrain && !remotes.toLowerCase().includes(config.project.remotePattern.toLowerCase())) return;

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
  if (notInitialised(config)) warnings.push(`unitas.config.json still names the template's placeholder repos, so saving can't open pull requests and the project isn't recognised. Run: node "${join(dir, "tools", "src", "cli.ts").replace(/\\/g, "/")}" init`);

  if (pluginRoot) {
    const installed = pluginVersion(pluginRoot);
    const latest = pluginVersion(join(dir, "integration"));
    if (installed && latest && installed !== latest)
      warnings.push(`The Unitas plugin is out of date (${installed} installed, ${latest} in the brain). Tell your person to run: claude plugin marketplace update unitas, then claude plugin update unitas@unitas, and restart.`);
  }

  const state = readState();
  const people = loadPeople(dir);
  const source = input.source ?? "startup";
  const commitExists = (sha?: string) => exists(dir, sha);

  // A resumed session already has the full brief in its conversation: send only what's new since then.
  const session = input.session_id ? state.sessions?.[input.session_id] : undefined;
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

  const cli = join(dir, "tools", "src", "cli.ts").replace(/\\/g, "/");
  const saveCommand = `node "${cli}" save`;
  const doneCommand = `node "${cli}" done`;
  // Teammates' new journal entries: the lines appended since that commit (journals are append-only),
  // so a wrong or future time written in an entry can't make it look new again.
  const journal = commitExists(fromCommit) ? newJournalEntries(dir, fromCommit as string) : undefined;
  const briefInput = { root: dir, user, config, lastSeenAt: sinceAt, warnings, sharedChanges, saveCommand, people, journal, journalIsNew: Boolean(journal), forYou, doneCommand };
  const brief = isUpdate ? (hasNews(briefInput) ? buildUpdate(briefInput) : "") : buildBrief(briefInput);

  const now = localStamp();
  const head = gitSync(dir, ["rev-parse", "HEAD"])?.trim();
  if (source === "startup" || source === "clear") {
    state.lastSeenAt = now;
    state.lastSeenCommit = head ?? state.lastSeenCommit;
  }
  if (input.session_id) {
    state.sessions = state.sessions ?? {};
    const s = (state.sessions[input.session_id] = state.sessions[input.session_id] ?? { startedAt: new Date().toISOString() });
    s.briefAt = now;
    s.briefCommit = head ?? s.briefCommit;
    s.lastActiveAt = new Date().toISOString();
    // After a compaction or /clear the topics and heads-ups handed over earlier are gone from the conversation.
    if (source === "compact" || source === "clear") s.topics = [];
    if (source !== "resume") s.headsUps = {};
    if (brief) for (const h of forYou) (s.headsUps ??= {})[h.id] = new Date().toISOString();
  }
  try {
    writeState(state);
  } catch { /* read-only home: the brief still works */ }

  if (!brief) return; // resumed, and nothing changed: add nothing to the conversation
  const out: Record<string, unknown> = { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: brief } };
  const forYouNote = forYou.length ? ` · ${headsUpNote(forYou.length, forYou.map((h) => agentName(people, h.from)))}` : "";
  if (source === "startup") {
    const n = (brief.match(/^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} · /gm) ?? []).length + sharedChanges.length;
    out.systemMessage = `Unitas brief loaded${n ? `: ${n} update(s) from teammates` : ""}${forYouNote}${warnings.length ? ` · ${warnings.length} warning(s)` : ""}`;
  } else if (forYouNote) out.systemMessage = `Unitas${forYouNote}`;
  process.stdout.write(JSON.stringify(out));
}
