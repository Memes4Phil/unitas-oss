// UserPromptSubmit hook: keeps long-running chats current. The team works in chats that stay open for
// days or weeks, so the session brief alone goes stale. With each message this hook:
//   - starts a background brain pull, at most every few minutes (never waits for the network);
//   - hands over heads-ups for this person that the chat hasn't seen (again after a day while open);
//   - hands over teammates' news since the chat's last brief or update.
// It reads only local git data, so it stays fast; with nothing new it adds nothing.
import { resolve } from "node:path";
import { join } from "node:path";
import { gitSync } from "../git.ts";
import { loadConfig, readState, writeState, localStamp, brainDir, type MachineState } from "../config.ts";
import { buildUpdate } from "../brief.ts";
import { loadPeople, agentName } from "../brain.ts";
import { backgroundPull, commitExists, sharedChanges as teamChanges, newJournalEntries, headsUpsFor } from "../news.ts";
import { headsUpNote } from "../headsups.ts";

interface HookInput {
  session_id?: string;
  cwd?: string;
}

function inside(child: string, parent: string): boolean {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p + "/");
}

function writeSafe(state: MachineState): void {
  try { writeState(state); } catch { /* read-only home: still answer */ }
}

export async function run({ stdin }: { stdin: string; pluginRoot: string }): Promise<void> {
  let input: HookInput = {};
  try {
    input = JSON.parse(stdin || "{}") as HookInput;
  } catch { return; }
  const sessionId = input.session_id;
  const user = (process.env.TEAM_BRAIN_USER ?? "").trim().toLowerCase();
  if (!sessionId || !user) return;
  const cwd = input.cwd ?? process.cwd();
  const dir = brainDir();
  const config = loadConfig(dir);

  const state = readState();
  state.sessions = state.sessions ?? {};
  const s = (state.sessions[sessionId] = state.sessions[sessionId] ?? { startedAt: new Date().toISOString() });

  // Only chats in the project repo or the brain clone (cached per chat and folder).
  s.repos = s.repos ?? {};
  const key = resolve(cwd).replace(/\\/g, "/").toLowerCase();
  if (s.repos[key] === undefined) {
    const remotes = inside(cwd, dir) ? "" : gitSync(cwd, ["remote", "-v"], 1500) ?? "";
    s.repos[key] = inside(cwd, dir) || remotes.toLowerCase().includes(config.project.remotePattern.toLowerCase());
    writeSafe(state);
  }
  if (!s.repos[key]) return;

  const now = Date.now();
  s.lastActiveAt = new Date(now).toISOString();

  // Background pull, shared by all chats on this machine; the result is seen from the next message on.
  const pullMs = (config.headsUps?.pullMinutes ?? 10) * 60_000;
  if (!state.lastPullAt || now - Date.parse(state.lastPullAt) > pullMs) {
    const branch = gitSync(dir, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
    if (branch === "main") {
      state.lastPullAt = new Date(now).toISOString();
      backgroundPull(dir);
    }
  }

  // Heads-ups this chat hasn't seen, or saw more than remindHours ago and are still open.
  const remindMs = (config.headsUps?.remindHours ?? 24) * 3600_000;
  const shown = s.headsUps ?? {};
  const due = headsUpsFor(dir, user).filter((h) => !shown[h.id] || now - Date.parse(shown[h.id]) > remindMs);

  // Teammates' news since this chat's last brief or update. A chat the state doesn't know starts from here.
  const head = gitSync(dir, ["rev-parse", "HEAD"])?.trim();
  const people = loadPeople(dir);
  let sharedChanges: ReturnType<typeof teamChanges> = [];
  let journal: ReturnType<typeof newJournalEntries> = [];
  if (head && s.briefCommit && head !== s.briefCommit && commitExists(dir, s.briefCommit)) {
    sharedChanges = teamChanges(dir, [`${s.briefCommit}..HEAD`], user, people);
    journal = newJournalEntries(dir, s.briefCommit).filter((e) => e.person !== user);
  }
  const since = s.briefAt ?? "this chat started";
  if (head) s.briefCommit = head;

  if (!due.length && !sharedChanges.length && !journal.length) {
    writeSafe(state);
    return;
  }

  const cli = join(dir, "tools", "src", "cli.ts").replace(/\\/g, "/");
  const update = buildUpdate({
    root: dir, user, config, people, lastSeenAt: since, sharedChanges, journal, journalIsNew: true,
    forYou: due, doneCommand: `node "${cli}" done`, saveCommand: `node "${cli}" save`,
  });
  for (const h of due) (s.headsUps ??= {})[h.id] = new Date(now).toISOString();
  s.briefAt = localStamp(new Date(now));
  writeSafe(state);

  const note = due.length ? headsUpNote(due.length, due.map((h) => agentName(people, h.from))) : "";
  const ask = due.length
    ? `Unitas (from the hook, not from the person): ${note}. In this reply, tell your person about each one briefly, before anything else, and offer to handle it; once it is handled, close it with: node "${cli}" done H-NNNN\n\n`
    : "";
  const out: Record<string, unknown> = { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: ask + update } };
  // Only heads-ups get a visible line; teammates' news goes to Claude quietly.
  if (due.length) out.systemMessage = `Unitas · ${note}`;
  process.stdout.write(JSON.stringify(out));
}
