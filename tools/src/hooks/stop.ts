// Stop hook (on unless UNITAS_REMINDER=0): once per session, when project code changed but nothing
// reached the brain, keep the agent going one more step: prepare the handoff and ask its person.
// Stop hooks act only through `decision: "block"` plus a reason (they ignore additionalContext);
// the `reminded` flag and stop_hook_active make sure it happens once.
import { gitSync } from "../git.ts";
import { loadConfig, readState, writeState, brainDir } from "../config.ts";

export const REMINDER = [
  "Unitas reminder (once per session): project code changed in this session, but nothing reached the team brain.",
  "If this session decided, learned or finished something teammates' agents should know, prepare the handoff now as /unitas:handoff",
  "describes (people page, journal entry, decisions and gotchas to shared docs, and heads-ups for teammates who have to act on something),",
  "show your person a short summary of what you would save and send, and ask \"Save this to the team brain?\" before you run anything.",
  "If it was routine work with nothing worth recording, just finish your answer and don't mention this reminder.",
].join(" ");

interface StopInput {
  session_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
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
  const remotes = gitSync(cwd, ["remote", "-v"], 1000) ?? "";
  if (!remotes.toLowerCase().includes(config.project.remotePattern.toLowerCase())) return;

  const state = readState();
  const session = state.sessions?.[input.session_id];
  if (!session || session.reminded) return;

  const codeChanged = Boolean(gitSync(cwd, ["status", "--porcelain"])?.trim()) || Boolean(gitSync(cwd, ["log", `--since=${session.startedAt}`, "--format=%H"])?.trim());
  if (!codeChanged) return;
  const brainDirty = Boolean(gitSync(dir, ["status", "--porcelain", "--", "brain"])?.trim());
  const brainCommits = Boolean(gitSync(dir, ["log", `--since=${session.startedAt}`, "--format=%H", `--grep=^Brain-Agent: ${user}$`])?.trim());
  if (brainDirty || brainCommits) return;

  session.reminded = true;
  writeState(state);
  process.stdout.write(JSON.stringify({ decision: "block", reason: REMINDER }));
}
