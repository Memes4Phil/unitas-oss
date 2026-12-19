// Stop hook (on unless UNITAS_REMINDER=0): once per session, when this person changed project code
// but nothing about it reached the brain, keep the agent going one more step: prepare the handoff
// and ask its person.
// Stop hooks act only through `decision: "block"` plus a reason (they ignore additionalContext);
// the `reminded` flag and stop_hook_active make sure it happens once.
import { join } from "node:path";
import { gitSync } from "../git.ts";
import { loadConfig, readState, writeState, brainDir } from "../config.ts";
import { isProjectRepo } from "../project.ts";
import { SHARED_PATHS } from "../news.ts";
import { LEDGER } from "../decisions.ts";

/**
 * What counts as "this session reached the brain": the journal (every handoff writes it) and the
 * shared docs. Bookkeeping does not: a heads-up sent or closed, a reserved decision number (the
 * ledger sits inside brain/decisions) or an edit of the people page says nothing about the work.
 */
const RECORD_PATHS = ["brain/journal", ...SHARED_PATHS, `:(exclude)${LEDGER}`];

/** The reminder. It names the handoff both ways: the slash command, and the skill file for a session without it. */
export function reminder(dir: string): string {
  const skill = join(dir, "integration", "skills", "handoff", "SKILL.md").replace(/\\/g, "/");
  return [
    "Unitas reminder (once per session): project code changed in this session, but nothing about it reached the team brain.",
    `If this session decided, learned or finished something teammates' agents should know, prepare the handoff now as /unitas:handoff describes (without that command: read and follow ${skill}):`,
    "people page, journal entry, decisions and gotchas to shared docs, and heads-ups for teammates who have to act on something.",
    "Show your person a short summary of what you would save and send, and ask \"Save this to the team brain?\" before you run anything.",
    "If it was routine work with nothing worth recording, just finish your answer and don't mention this reminder.",
  ].join(" ");
}

interface StopInput {
  session_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
}

/**
 * Did this person commit to the project since `since`? Commits that only arrived with a pull are
 * someone else's, and so is the merge commit a pull makes: neither is this session's work.
 */
function ownCommitsSince(cwd: string, since: string): boolean {
  // Compared as plain text, line by line: an address can hold "+" and ".", which a git pattern would read as wildcards.
  const email = (gitSync(cwd, ["config", "user.email"]) ?? "").trim().toLowerCase();
  if (!email) return false;
  const authors = gitSync(cwd, ["log", "--no-merges", `--since=${since}`, "--format=%ae"]) ?? "";
  return authors.split("\n").some((a) => a.trim().toLowerCase() === email);
}

export async function run({ stdin }: { stdin: string; pluginRoot: string }): Promise<void> {
  let input: StopInput = {};
  try {
    input = JSON.parse(stdin || "{}") as StopInput;
  } catch { /* defaults */ }
  if (input.stop_hook_active || !input.session_id) return;
  const cwd = input.cwd ?? process.cwd();
  const dir = brainDir();
  const user = (process.env.TEAM_BRAIN_USER ?? "").trim().toLowerCase();
  const config = loadConfig(dir);
  if (!isProjectRepo(cwd, config)) return;

  const state = readState();
  const session = state.sessions?.[input.session_id];
  if (!session || session.reminded) return;

  const codeChanged = Boolean(gitSync(cwd, ["status", "--porcelain"])?.trim()) || ownCommitsSince(cwd, session.startedAt);
  if (!codeChanged) return;
  // Written but not saved yet (the agent is in the middle of a handoff), or saved since the session
  // started. All refs are searched, so a proposal that was pushed for review counts too.
  const brainDirty = Boolean(gitSync(dir, ["status", "--porcelain", "--", ...RECORD_PATHS])?.trim());
  const brainCommits = Boolean(gitSync(dir, ["log", "--all", `--since=${session.startedAt}`, "--format=%H", `--grep=^Brain-Agent: ${user}$`, "--", ...RECORD_PATHS])?.trim());
  if (brainDirty || brainCommits) return;

  session.reminded = true;
  writeState(state);
  process.stdout.write(JSON.stringify({ decision: "block", reason: reminder(dir) }));
}
