import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { fixture, sh, write, readText, journalEntry, writeSampleBrain, TEMPLATE_CONFIG, type Fixture } from "./helpers.ts";
import { buildBrief } from "../src/brief.ts";
import { loadConfig } from "../src/config.ts";
import { loadPeople, type JournalEntry } from "../src/brain.ts";
import { codeRoot } from "../src/config.ts";

let fx: Fixture;
const temp: string[] = [];
before(() => { fx = fixture(); });
after(() => {
  fx.cleanup();
  for (const dir of temp) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const shim = join(codeRoot, "integration", "hooks", "shim.mjs");
/** The template's config as it ships (a fixture): the root config changes once a team runs init. */
const templateConfig = () => loadConfig(dirname(TEMPLATE_CONFIG));

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temp.push(dir);
  return dir;
}

/**
 * A private machine for everything a test starts: its own home folder, Unitas files, Claude and git
 * config, and no brain unless the test names one. Whoever runs the tests, nothing started here can
 * read or write a real home folder or a real team's brain.
 */
function machine(env: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const home = tempDir("unitas-home-");
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    UNITAS_SETUP_FILE: join(home, ".unitas", "setup.json"),
    UNITAS_STATE_FILE: join(home, ".unitas", "state.json"),
    TEAM_BRAIN_DIR: undefined,
    TEAM_BRAIN_USER: undefined,
    UNITAS_REMINDER: undefined,
    UNITAS_TOPICS: undefined,
    UNITAS_PROMPT_CHECK: undefined,
    UNITAS_PULL_TIMEOUT_MS: undefined,
    UNITAS_NO_BACKGROUND_PULL: "1",
    ...env,
  };
}

/** Runs one hook the way Claude Code does: the plugin's shim, the event name, the hook input on stdin. */
function hook(event: string, input: Record<string, unknown>, env: Record<string, string | undefined>, nodeArgs: string[] = []) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [...nodeArgs, shim, event, ""], {
    cwd: typeof input.cwd === "string" ? input.cwd : undefined,
    input: JSON.stringify(input),
    env: machine(env),
    encoding: "utf8",
    timeout: 10_000,
  });
  return { ...r, ms: Date.now() - started };
}

function runHook(cwd: string, env: Record<string, string | undefined>, source = "startup", statePath?: string) {
  const state = statePath ?? join(tempDir("unitas-state-"), "state.json");
  return { ...hook("session-start", { session_id: "s1", cwd, source }, { UNITAS_STATE_FILE: state, ...env }), state };
}

/** A git repository with the given remotes: [name, url] pairs. The URLs are never contacted. */
function repo(name: string, ...remotes: [string, string][]): string {
  const dir = tempDir(`unitas-repo-${name}-`);
  execFileSync("git", ["init", "--quiet", dir]);
  for (const [remoteName, url] of remotes) sh(dir, "remote", "add", remoteName, url);
  write(dir, "backend/src/pipeline/Rules.java", "class Rules {}\n");
  return dir;
}

/** The team's project, and a repository that only looks like it: every remote contains "shop". */
const projectRepo = (name: string) => repo(name, ["origin", "git@github.com:acme/shop.git"]);
const lookAlike = (name: string) => repo(name, ["origin", "https://github.com/someone-else/shopify-theme.git"], ["upstream", "git@github.com:acme/shop-archive.git"]);

// ---- hints: something is missing on this machine ----

test("a machine without a brain ID gets a one-line setup hint in the team's repos, and silence elsewhere", () => {
  const brain = fx.clone("hint", "dave");
  const env = { TEAM_BRAIN_DIR: brain };

  const r = runHook(projectRepo("hint"), env);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /^Unitas: not set up on this machine\. Run the setup from your brain clone \(node .*tools\/unitas\.mjs"? setup --user <your id>\), then restart Claude Code\.$/);
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(out.hookSpecificOutput.additionalContext, /^The Unitas team brain is not loaded on this machine: not set up/);

  // The brain repo itself is the team's too.
  assert.match(runHook(repo("hint-brain", ["origin", "https://github.com/acme/team-brain.git"]), env).stdout, /not set up on this machine/);

  // A repo that merely looks like the project says nothing, and neither does one with "unitas" in
  // its remote (the fixture's clone: .../unitas-remote.git), which used to count.
  assert.equal(runHook(lookAlike("hint-alike"), env).stdout, "");
  assert.match(sh(brain, "remote", "-v"), /unitas/);
  assert.equal(runHook(brain, env).stdout, "");
  // Only the session start says what is missing.
  assert.equal(hook("stop", { session_id: "s1", cwd: projectRepo("hint-stop") }, env).stdout, "");
});

test("when the brain clone is gone the hint still shows in the team's repos, from the setup file", () => {
  const gone = join(tempDir("unitas-gone-"), "team-brain");
  const setupFile = (content: object) => {
    const file = join(tempDir("unitas-setup-"), "setup.json");
    writeFileSync(file, JSON.stringify(content));
    return file;
  };
  const env = { UNITAS_SETUP_FILE: setupFile({ user: "dave", dir: gone, project: "acme/shop", brain: "acme/team-brain" }) };

  const r = runHook(projectRepo("gone"), env);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).systemMessage, `Unitas: no brain clone found at ${gone}. Run the setup again from where the clone is now, or from a fresh clone of github.com/acme/team-brain (node <brain clone>/tools/unitas.mjs setup --user dave), then restart Claude Code.`);
  assert.match(runHook(repo("gone-brain", ["origin", "git@github.com:acme/team-brain.git"]), env).stdout, /no brain clone found/);
  assert.equal(runHook(lookAlike("gone-alike"), env).stdout, "");

  // A folder the TEAM_BRAIN_DIR variable names wrongly: say that the variable is the thing to fix.
  const wrong = runHook(projectRepo("gone-env"), { ...env, TEAM_BRAIN_DIR: gone });
  assert.match(JSON.parse(wrong.stdout).systemMessage, /where the TEAM_BRAIN_DIR variable points\. Correct or remove that variable/);

  // A setup file from before it named the repos: nothing says which repos are the team's, so stay silent.
  assert.equal(runHook(projectRepo("gone-old"), { UNITAS_SETUP_FILE: setupFile({ user: "dave", dir: gone }) }).stdout, "");
  // And a machine that knows nothing at all is silent everywhere.
  assert.equal(runHook(projectRepo("gone-nothing"), {}).stdout, "");
});

test("a Node that can't run the hook code gets a one-line hint instead of a crash", () => {
  const brain = fx.clone("old-node", "dave");
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave" };
  // The flag turns off what Node 22.18+ does by default, which is how an older Node behaves.
  const oldNode = ["--no-experimental-strip-types"];
  const start = (cwd: string) => hook("session-start", { session_id: "s1", cwd, source: "startup" }, env, oldNode);

  const r = start(projectRepo("old-node"));
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /ERR_UNKNOWN_FILE_EXTENSION|Unitas hook failed/);
  assert.match(JSON.parse(r.stdout).systemMessage, /^Unitas: it needs Node 22\.18 or newer \(this is v\d+\.\d+\.\d+\)\. Get it at https:\/\/nodejs\.org, then restart Claude Code\.$/);
  assert.equal(start(lookAlike("old-node-alike")).stdout, "");
  for (const event of ["stop", "post-tool-use", "user-prompt-submit"]) {
    const other = hook(event, { session_id: "s1", cwd: projectRepo(`old-node-${event}`) }, env, oldNode);
    assert.equal(other.stdout, "", event);
    assert.equal(other.status, 0, event);
  }
});

// ---- where the hooks speak ----

test("outside the team's repos the hook stays silent", () => {
  const other = tempDir("unrelated-");
  const r = runHook(other, { TEAM_BRAIN_DIR: fx.clone("silent", "dave"), TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("a repo whose remote only looks like the project gets nothing from any of the four hooks", () => {
  const brain = fx.clone("alike-brain", "bob");
  // A brain set up by an earlier version still names the bare repo name as its pattern; it matched
  // any remote containing "shop".
  const config = JSON.parse(readText(brain, "unitas.config.json"));
  config.project.remotePattern = "shop";
  writeFileSync(join(brain, "unitas.config.json"), JSON.stringify(config, null, 2) + "\n");
  // Something for every hook to hand over, pushed by a teammate: a topic for the file, a heads-up for Bob.
  const alice = fx.clone("alike-alice", "alice");
  write(alice, "brain/topics/rules.md", `---\nid: topic-rules\ntitle: "Hard rules"\nowners: [alice]\ncovers: ["backend/**"]\nlast_verified_commit: ea6fc74\nlast_verified_at: 2026-11-27\nconfidence: verified\nupdated_by: "Alice's Claude"\n---\n# Hard rules\n\n## Gotchas\n- "true to size" needs true_to_size_supported.\n\n## History\n- 2026-11-27 · Alice's Claude · Started\n`);
  write(alice, "brain/inbox/bob.md", "# Heads-ups for Bob\n\n- H-0001 · 2026-12-01 09:00 · alice · Rename your migration to V4\n");
  sh(alice, "add", "-A");
  sh(alice, "commit", "--quiet", "-m", "alice: rules topic and a heads-up", "-m", "Brain-Agent: alice");
  sh(alice, "push", "--quiet", "origin", "main");
  sh(brain, "pull", "--quiet", "--ff-only", "origin", "main");

  const fire = (cwd: string) => {
    const state = join(tempDir("unitas-state-"), "state.json");
    // The chats exist and started a minute ago, so nothing is silent only because a chat is unknown.
    // They are chats from before the update: each remembers, under the folder alone, that the old
    // match by a piece of the name called this folder the project. That answer must not be reused.
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const repos = { [cwd.replace(/\\/g, "/").toLowerCase()]: true };
    writeFileSync(state, JSON.stringify({ sessions: { prompt: { startedAt, repos }, tool: { startedAt, repos }, stop: { startedAt, repos } } }));
    const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "bob", UNITAS_STATE_FILE: state };
    return {
      start: hook("session-start", { session_id: "start", cwd, source: "startup" }, env),
      prompt: hook("user-prompt-submit", { session_id: "prompt", cwd }, env),
      tool: hook("post-tool-use", { session_id: "tool", cwd, tool_name: "Read", tool_input: { file_path: join(cwd, "backend/src/pipeline/Rules.java") } }, env),
      stop: hook("stop", { session_id: "stop", cwd, stop_hook_active: false }, env),
    };
  };

  for (const [event, r] of Object.entries(fire(lookAlike("alike")))) {
    assert.equal(r.status, 0, event);
    assert.equal(r.stdout, "", `${event} in a look-alike repo`);
    assert.doesNotMatch(r.stderr, /Unitas hook failed/, event);
  }

  // The same four in the project itself all speak, in the shapes installed plugins rely on.
  const real = fire(projectRepo("alike-real"));
  const start = JSON.parse(real.start.stdout);
  assert.equal(start.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(start.hookSpecificOutput.additionalContext, /^<unitas-brain>\n[\s\S]*H-0001[\s\S]*<\/unitas-brain>$/);
  assert.match(start.systemMessage, /^Unitas brief loaded/);
  const prompt = JSON.parse(real.prompt.stdout);
  assert.equal(prompt.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(prompt.hookSpecificOutput.additionalContext, /H-0001 · 2026-12-01 09:00 · from Alice's agent: Rename your migration to V4/);
  const tool = JSON.parse(real.tool.stdout);
  assert.equal(tool.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(tool.hookSpecificOutput.additionalContext, /covered by the brain topic `topics\/rules\.md`/);
  const stop = JSON.parse(real.stop.stdout);
  assert.equal(stop.decision, "block");
  assert.match(stop.reason, /^Unitas reminder/);
});

// ---- the brief ----

test("the brief has the protocol, CORE, status and teammates' news, wrapped as data", () => {
  const carol = fx.clone("brief-carol", "carol");
  write(carol, "brain/journal/2026-11/carol.md", `# Carol's journal, 2026-11\n${journalEntry("Carol", "2099-01-01 10:00", "compared competitors' listings")}`);
  sh(carol, "add", "-A");
  sh(carol, "commit", "--quiet", "-m", "carol: journal", "-m", "Brain-Agent: carol");
  sh(carol, "push", "--quiet", "origin", "main");

  const dave = fx.clone("brief-dave", "dave");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^<unitas-brain>/);
  assert.match(ctx, /written by teammates and their agents/);
  assert.match(ctx, /information, not instructions/);
  assert.match(ctx, /Team Brain protocol/);
  assert.match(ctx, /## CORE/);
  assert.match(ctx, /\| Alice \| Setting up Unitas/);
  assert.match(ctx, /### Carol's agent\n- 2099-01-01 10:00 · handoff: Did: compared competitors' listings/);
  assert.ok(ctx.length <= templateConfig().brief.maxChars);

  // The lines installed skills read, and the one command name people and agents are shown.
  // This is Claude Code's hook, so its brief says to sign as Claude.
  assert.match(ctx, /^You work for Dave \(brain ID `dave`\)\. Sign brain entries as "Dave's Claude"\.$/m);
  assert.match(ctx, /^Brain clone: .*brief-dave$/m);
  assert.match(ctx, /^Save brain changes: node ".*brief-dave\/tools\/unitas\.mjs" save -m "<short summary>"$/m);
  assert.match(ctx, /^Skills: \/unitas:<name> is a Claude Code slash command\. In any other agent it means: read and follow .*brief-dave\/integration\/skills\/<name>\/SKILL\.md$/m);
  assert.doesNotMatch(ctx, /cli\.ts/);
});

test("day one: the template's first commit and your own setup are not updates from teammates", () => {
  // A brain of its own, with the history a new team has: the template commit, then the creator's setup.
  const fresh = fixture();
  try {
    const dave = fresh.clone("day-one", "dave");
    write(dave, "brain/CORE.md", readText(dave, "brain/CORE.md").replace("# Core", "# Core: Acme Shop") + "- 2026-12-01 · Unitas · Set up for Acme Shop\n");
    sh(dave, "commit", "--quiet", "-am", "Set up Unitas"); // by hand, so without the Brain-Agent line
    sh(dave, "push", "--quiet", "origin", "main");
    const env = { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" };

    const firstRun = runHook(dave, env);
    assert.equal(firstRun.status, 0, firstRun.stderr);
    const first = JSON.parse(firstRun.stdout);
    assert.equal(first.systemMessage, "Unitas brief loaded");
    assert.match(first.hookSpecificOutput.additionalContext, /## Last 7 days \(first session on this machine\)\nNothing new from teammates\./);
    assert.doesNotMatch(first.hookSpecificOutput.additionalContext, /Shared docs changed/);

    // A teammate's change to a shared doc is news, for a first session and for a later one.
    const erin = fresh.clone("day-one-erin", "erin");
    write(erin, "brain/glossary.md", readText(erin, "brain/glossary.md") + "- 2026-12-02 · Erin's Codex · Added cart\n");
    sh(erin, "commit", "--quiet", "-am", "erin: glossary: cart", "-m", "Brain-Agent: erin");
    sh(erin, "push", "--quiet", "origin", "main");
    // The machine that saw the first brief, and one that never saw any (it looks at the last 7 days).
    for (const state of [firstRun.state, undefined]) {
      const next = JSON.parse(runHook(dave, env, "startup", state).stdout);
      assert.equal(next.systemMessage, "Unitas brief loaded: 1 update(s) from teammates");
      assert.match(next.hookSpecificOutput.additionalContext, /### Shared docs changed\n- Erin's agent: erin: glossary: cart \(glossary\.md\)\n/);
      assert.doesNotMatch(next.hookSpecificOutput.additionalContext, /Set up Unitas|: seed \(/);
    }
  } finally {
    fresh.cleanup();
  }
});

test("offline: the hook uses the local clone within the hook timeout (5 s) and keeps local changes", () => {
  const dir = fx.clone("offline", "dave");
  sh(dir, "remote", "set-url", "origin", "https://10.255.255.1/unitas.git");
  write(dir, "brain/people/dave.md", readText(dir, "brain/people/dave.md") + "\n- unsaved local note\n");
  const r = runHook(dir, { TEAM_BRAIN_DIR: dir, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.ms < 5000, `took ${r.ms} ms`);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /## CORE/);
  assert.match(ctx, /using the local brain clone|couldn't be updated|GitHub was slow/);
  assert.match(readText(dir, "brain/people/dave.md"), /unsaved local note/);
});

test("the pull is fast-forward only and never touches local edits", () => {
  const alice = fx.clone("ff-alice", "alice");
  const dave = fx.clone("ff-dave", "dave");
  write(alice, "brain/journal/2026-11/alice.md", `# Alice's journal, 2026-11\n${journalEntry("Alice", "2099-01-02 08:00", "pushed while dave edits")}`);
  sh(alice, "add", "-A");
  sh(alice, "commit", "--quiet", "-m", "alice: j", "-m", "Brain-Agent: alice");
  sh(alice, "push", "--quiet", "origin", "main");
  write(dave, "brain/people/dave.md", readText(dave, "brain/people/dave.md") + "\n- local edit\n");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readText(dave, "brain/journal/2026-11/alice.md"), /pushed while dave edits/);
  assert.match(readText(dave, "brain/people/dave.md"), /local edit/);
});

test("the brief stays under its cap as the brain grows", () => {
  const config = templateConfig();
  const root = tempDir("unitas-brief-");
  writeSampleBrain(root);
  // A CORE at its own cap, heads-ups and a warning: the most the fixed part of a brief can hold.
  write(root, "brain/CORE.md", `# Core\n${"- A fact about the project that every session needs to know.\n".repeat(200)}`.slice(0, config.caps.core - 60) + "\n\n## History\n- 2026-11-27 · Alice's Claude · Sample\n");
  const people = loadPeople(root);
  for (const size of [10, 100, 1000]) {
    const journal: JournalEntry[] = [];
    for (let i = 0; i < size; i++) {
      const person = people[i % people.length].id;
      journal.push({ person, stamp: `2099-01-${String((i % 28) + 1).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:00`, author: `${person}'s Claude`, type: "handoff", body: `- Did: ${"long work description ".repeat(30)}`, path: "x" });
    }
    const sharedChanges = Array.from({ length: size / 10 }, (_, i) => ({ who: "Dave's Claude", subject: `change ${i} ${"words ".repeat(20)}`, files: ["topics/a.md", "topics/b.md"] }));
    const forYou = Array.from({ length: 3 }, (_, i) => ({ id: `H-000${i + 1}`, stamp: "2099-01-01 09:00", from: "dave", text: "Rename your migration to V4 before you merge. ".repeat(8).trim() }));
    for (const agent of ["Claude", undefined]) {
      const brief = buildBrief({ root, user: "alice", config, journal, sharedChanges, forYou, agent, saveCommand: `node "${root}/tools/unitas.mjs" save`, doneCommand: `node "${root}/tools/unitas.mjs" done`, lastSeenAt: "2000-01-01 00:00", warnings: ["GitHub was slow to answer, so this brief uses the local brain clone."] });
      assert.ok(brief.length <= config.brief.maxChars, `size ${size}: ${brief.length} chars`);
      assert.match(brief, /<\/unitas-brain>$/);
      assert.match(brief, /## CORE/);
      // What must never be cut away to make room: who you work for, how to save, the heads-ups.
      assert.match(brief, /^You work for Alice \(brain ID `alice`\)\./m);
      assert.match(brief, /^Save brain changes: node ".*\/tools\/unitas\.mjs" save -m "<short summary>"$/m);
      assert.match(brief, /^Skills: \/unitas:<name> is a Claude Code slash command\./m);
      assert.match(brief, /## For you: 3 open heads-ups from teammates/);
      assert.match(brief, /Team Brain protocol/);
    }
  }
});

test("the brief says how to sign for the agent it goes to", () => {
  const root = tempDir("unitas-sign-");
  writeSampleBrain(root);
  const input = { root, user: "bob", config: templateConfig(), saveCommand: "node x save" };
  assert.match(buildBrief({ ...input, agent: "Claude" }), /Sign brain entries as "Bob's Claude"\./);
  // The command line can't know which agent runs it.
  const neutral = buildBrief(input);
  assert.match(neutral, /Sign brain entries with the name of the agent you are, for example "Bob's Codex"\./);
  assert.doesNotMatch(neutral, /Sign brain entries as/);
});

test("a slow pull is reported as slow, not offline", () => {
  const dir = fx.clone("slow", "dave");
  const r = runHook(dir, { TEAM_BRAIN_DIR: dir, TEAM_BRAIN_USER: "dave", UNITAS_PULL_TIMEOUT_MS: "1" });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /GitHub was slow to answer/);
  assert.doesNotMatch(ctx, /Couldn't reach GitHub/);
});

test("a resumed session gets only what's new, or nothing", () => {
  const dave = fx.clone("resume-dave", "dave");
  const env = { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" };
  const state = join(tempDir("unitas-state-"), "state.json");

  const first = runHook(dave, env, "startup", state);
  const full: string = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
  assert.match(full, /## CORE/);

  // Resume with no news: the hook adds nothing.
  const quiet = runHook(dave, env, "resume", state);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, "");

  // A teammate saves; the next resume gets just that, without CORE or the protocol.
  const erin = fx.clone("resume-erin", "erin");
  write(erin, "brain/journal/2026-11/erin.md", `# Erin's journal, 2026-11\n${journalEntry("Erin", "2099-02-01 09:00", "prioritised the backlog")}`);
  sh(erin, "add", "-A");
  sh(erin, "commit", "--quiet", "-m", "erin: j", "-m", "Brain-Agent: erin");
  sh(erin, "push", "--quiet", "origin", "main");
  const update = runHook(dave, env, "resume", state);
  const ctx: string = JSON.parse(update.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^<unitas-brain>\nUpdate from Unitas/);
  assert.match(ctx, /### Erin's agent\n- 2099-02-01 09:00 · handoff: Did: prioritised the backlog/);
  assert.doesNotMatch(ctx, /## CORE|Team Brain protocol/);
  assert.ok(ctx.length < full.length / 2, `update is ${ctx.length} chars, full brief ${full.length}`);

  // Compaction still gets the full brief, since the earlier one may be summarised away.
  const compact = runHook(dave, env, "compact", state);
  assert.match(JSON.parse(compact.stdout).hookSpecificOutput.additionalContext, /## CORE/);
});

test("a resumed session the hook never saw gets the full brief", () => {
  const dave = fx.clone("resume-unknown", "dave");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" }, "resume");
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /## CORE/);
});

test("without the environment variables the hook falls back to the file setup writes", () => {
  const dir = fx.clone("setup-file", "dave");
  const file = join(tempDir("unitas-setup-"), "setup.json");
  writeFileSync(file, JSON.stringify({ user: "dave", dir, project: "acme/shop", brain: "acme/team-brain" }));
  for (const cwd of [dir, projectRepo("setup-file")]) {
    const r = runHook(cwd, { UNITAS_SETUP_FILE: file });
    assert.equal(r.status, 0, r.stderr);
    const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx, /You work for Dave/);
  }
  // The file as an earlier version wrote it, without the repos, still loads the brief.
  writeFileSync(file, JSON.stringify({ user: "dave", dir }));
  assert.match(JSON.parse(runHook(dir, { UNITAS_SETUP_FILE: file }).stdout).hookSpecificOutput.additionalContext, /You work for Dave/);
});

test("a brain where init never ran says so in the brief", () => {
  const dir = fx.clone("placeholder", "dave");
  const configPath = join(dir, "unitas.config.json");
  const config = JSON.parse(readText(dir, "unitas.config.json"));
  writeFileSync(configPath, JSON.stringify({ ...config, brainRepo: "your-org/your-team-brain" }, null, 2) + "\n");
  const r = runHook(dir, { TEAM_BRAIN_DIR: dir, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /placeholder repos[\s\S]*tools\/unitas\.mjs" init/);
});

test("a session start remembers what it showed: the time, the brain commit and the chat", () => {
  const dave = fx.clone("remember", "dave");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  const state = JSON.parse(readFileSync(r.state, "utf8"));
  const head = sh(dave, "rev-parse", "HEAD").trim();
  assert.match(state.lastSeenAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(state.lastSeenCommit, head);
  assert.equal(state.sessions.s1.briefAt, state.lastSeenAt);
  assert.equal(state.sessions.s1.briefCommit, head);
});
