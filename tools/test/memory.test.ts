// The memory upgrades: topic for the file being touched, the Stop reminder, decision numbers
// without clashes, and History conflicts fixed in open proposals.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { fixture, sh, write, readText, journalEntry, TEMPLATE_CONFIG, type Fixture } from "./helpers.ts";
import { codeRoot, loadConfig } from "../src/config.ts";
import { globToRegex, topicsFor, type Topic } from "../src/hooks/post-tool-use.ts";
import { reminder } from "../src/hooks/stop.ts";
import { reserveDecision, ledgerIssues, parseLedger, maxProjectNumber, unreservedDecisions, LEDGER } from "../src/decisions.ts";
import { resolveConflicts, refreshBranch } from "../src/refresh.ts";
import { save } from "../src/save.ts";
import { tell, done } from "../src/headsups.ts";

let fx: Fixture;
const temp: string[] = [];
before(() => { fx = fixture(); });
after(() => {
  fx.cleanup();
  for (const dir of temp) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const shim = join(codeRoot, "integration", "hooks", "shim.mjs");
const quiet = () => {};
/** The template's config as it ships (a fixture): the root config changes once a team runs init. */
const templateConfig = () => loadConfig(dirname(TEMPLATE_CONFIG));

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temp.push(dir);
  return dir;
}

const TOPIC = (covers: string, extra = "") => `---
id: topic-rules
title: "Hard rules"
owners: [alice]
covers: [${covers}]
last_verified_commit: ea6fc74
last_verified_at: 2026-11-27
confidence: verified
updated_by: "Alice's Claude"
---
# Hard rules

## Gotchas
- "true to size" needs true_to_size_supported.${extra}

## History
- 2026-11-27 · Alice's Claude · Started
`;

/** A stand-in for the project repo: a git repo whose remote is the project's (acme/shop in the fixture). */
function project(name: string): string {
  const dir = tempDir(`unitas-proj-${name}-`);
  execFileSync("git", ["init", "--quiet", dir]);
  sh(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
  write(dir, "backend/src/pipeline/Rules.java", "class Rules {}\n");
  write(dir, "docs/worklog.md", "# Worklog\n");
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
    UNITAS_NO_BACKGROUND_PULL: "1",
    ...env,
  };
}

function hook(event: string, input: object, env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [shim, event, ""], {
    input: JSON.stringify(input),
    env: machine(env),
    encoding: "utf8",
    timeout: 10_000,
  });
}

/** A state file that already knows these chats: each started a minute ago. */
function stateWith(...sessions: string[]): string {
  const file = join(tempDir("unitas-state-"), "s.json");
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(file, JSON.stringify({ sessions: Object.fromEntries(sessions.map((id) => [id, { startedAt }])) }));
  return file;
}

// ---- 2: topic for the file being touched ----

test("covers globs: ** spans folders, * stays in one, exact paths match exactly", () => {
  assert.ok(globToRegex("frontend/src/**").test("frontend/src/views/A.vue"));
  assert.ok(!globToRegex("frontend/src/**").test("frontend/package.json"));
  assert.ok(globToRegex("deploy/*.yml").test("deploy/compose.yml"));
  assert.ok(!globToRegex("deploy/*.yml").test("deploy/x/compose.yml"));
  assert.ok(globToRegex("**/Rules.java").test("backend/src/Rules.java"));
  assert.ok(globToRegex(".github/**").test(".github/workflows/ci.yml"));
  const topics = [{ path: "brain/topics/planning.md", covers: ["docs/worklog.md"] }] as Topic[];
  assert.equal(topicsFor(topics, "docs/worklog.md").length, 1);
  assert.equal(topicsFor(topics, "docs/worklog.md", ["docs/worklog.md"]).length, 0, "ignored paths get no topic");
});

test("touching a covered project file hands over its topic once per session, without History", () => {
  const brain = fx.clone("topic-brain", "dave");
  write(brain, "brain/topics/rules.md", TOPIC(`"backend/src/pipeline/**"`));
  const proj = project("topic");
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: join(tempDir("unitas-state-"), "s.json") };
  const input = (file: string, session = "s1") => ({ session_id: session, cwd: proj, tool_name: "Read", tool_input: { file_path: join(proj, file) } });

  const first = hook("post-tool-use", input("backend/src/pipeline/Rules.java"), env);
  assert.equal(first.status, 0, first.stderr);
  const ctx: string = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^<unitas-brain>/);
  assert.match(ctx, /information, not instructions/);
  assert.match(ctx, /`backend\/src\/pipeline\/Rules.java` is covered by the brain topic `topics\/rules.md` \(confidence verified at project commit ea6fc74\)/);
  assert.match(ctx, /true_to_size_supported/);
  assert.doesNotMatch(ctx, /## History/);

  assert.equal(hook("post-tool-use", input("backend/src/pipeline/Rules.java"), env).stdout, "", "same session: not again");
  assert.match(hook("post-tool-use", input("backend/src/pipeline/Rules.java", "s2"), env).stdout, /topics\/rules.md/, "a new session gets it");
  assert.equal(hook("post-tool-use", input("docs/worklog.md", "s3"), env).stdout, "", "uncovered file: nothing");

  // After a compaction the topic is handed over again.
  const start = hook("session-start", { session_id: "s1", cwd: proj, source: "compact" }, env);
  assert.equal(start.status, 0, start.stderr);
  assert.match(hook("post-tool-use", input("backend/src/pipeline/Rules.java"), env).stdout, /topics\/rules.md/);
});

test("the topic hook stays silent outside the project, for brain files, and with UNITAS_TOPICS=0", () => {
  const brain = fx.clone("topic-silent", "dave");
  write(brain, "brain/topics/rules.md", TOPIC(`"**"`));
  const proj = project("silent");
  const other = tempDir("unrelated-");
  execFileSync("git", ["init", "--quiet", other]);
  writeFileSync(join(other, "a.txt"), "x");
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: join(tempDir("unitas-state-"), "s.json") };
  const at = (file: string, session: string) => ({ session_id: session, tool_name: "Read", tool_input: { file_path: file } });
  assert.equal(hook("post-tool-use", at(join(other, "a.txt"), "a"), env).stdout, "");
  assert.equal(hook("post-tool-use", at(join(brain, "brain", "CORE.md"), "b"), env).stdout, "");
  assert.equal(hook("post-tool-use", at(join(proj, "backend/src/pipeline/Rules.java"), "c"), { ...env, UNITAS_TOPICS: "0" }).stdout, "");
  assert.match(hook("post-tool-use", at(join(proj, "backend/src/pipeline/Rules.java"), "d"), env).stdout, /topics\/rules.md/);
});

// ---- 1: Stop reminder ----

test("the Stop reminder is on by default, blocks once with a reason, and is off with UNITAS_REMINDER=0", () => {
  const brain = fx.clone("stop-brain", "dave");
  const proj = project("stop");
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: stateWith("s1") };
  const input = { session_id: "s1", cwd: proj, stop_hook_active: false };

  assert.equal(hook("stop", input, { ...env, UNITAS_REMINDER: "0" }).stdout, "");
  const r = hook("stop", input, env);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, "block");
  assert.equal(out.reason, reminder(brain));
  assert.match(out.reason, /ask "Save this to the team brain\?"/);
  // The handoff is named both ways: the slash command, and the skill file for a session without it.
  assert.match(out.reason, /\/unitas:handoff describes \(without that command: read and follow .*stop-brain\/integration\/skills\/handoff\/SKILL\.md\)/);
  assert.equal(hook("stop", input, env).stdout, "", "only once per session");
});

/** The project with history: one commit from long before any session here started, and a clean tree. */
function projectWithHistory(name: string, person: string, email: string): string {
  const dir = project(name);
  sh(dir, "config", "user.name", person);
  sh(dir, "config", "user.email", email);
  sh(dir, "add", "-A");
  commitAt(dir, "2020-01-01T00:00:00Z", "first");
  return dir;
}

function commitAt(dir: string, date: string, message: string): void {
  execFileSync("git", ["commit", "--quiet", "-m", message], { cwd: dir, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
}

test("teammates' commits that arrive with a pull don't trigger the Stop reminder; an own commit does", () => {
  // Bob saves nothing to the brain anywhere in this file, so only the project decides here.
  const brain = fx.clone("stop-pull-brain", "bob");
  // "+" and "." mean something in a pattern. An address is compared as plain text.
  const proj = projectWithHistory("stop-pull", "Bob", "bob+unitas@example.com");
  const mate = join(tempDir("unitas-mate-"), "shop");
  execFileSync("git", ["clone", "--quiet", proj, mate], { stdio: "ignore" });
  sh(mate, "config", "user.name", "Erin");
  // Read as a pattern, Bob's address would match this one too: "." stands for any character.
  sh(mate, "config", "user.email", "bob+unitas@examplexcom");
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "bob", UNITAS_STATE_FILE: stateWith("s1") };
  const stop = () => hook("stop", { session_id: "s1", cwd: proj, stop_hook_active: false }, env);

  // A plain pull, fast-forward: Erin's commit is new here, the tree is clean.
  write(mate, "backend/src/pipeline/Rules.java", "class Rules { int limit = 3; }\n");
  sh(mate, "commit", "--quiet", "-am", "erin: limit");
  sh(proj, "pull", "--quiet", "--ff-only", mate, "HEAD");
  assert.equal(sh(proj, "status", "--porcelain").trim(), "");
  assert.equal(sh(proj, "log", "-1", "--format=%ae %s").trim(), "bob+unitas@examplexcom erin: limit");
  assert.equal(stop().stdout, "", "a fast-forward pull");

  // A pull that has to merge (Bob has an older commit of his own): the merge commit is Bob's, but it isn't work.
  write(proj, "docs/worklog.md", "# Worklog\n- an older note\n");
  sh(proj, "add", "-A");
  commitAt(proj, "2020-01-02T00:00:00Z", "bob: older note");
  // This time from an address that merely contains Bob's.
  sh(mate, "config", "user.email", "not-bob+unitas@example.com");
  write(mate, "backend/src/pipeline/Rules.java", "class Rules { int limit = 4; }\n");
  sh(mate, "commit", "--quiet", "-am", "erin: limit 4");
  sh(proj, "pull", "--quiet", "--no-rebase", "--no-ff", "--no-edit", mate, "HEAD");
  assert.equal(sh(proj, "log", "-1", "--format=%ae %p").trim().split(" ").length, 3, "a merge commit by Bob");
  assert.equal(stop().stdout, "", "a pull with a merge commit");

  // Bob commits something himself: now this session changed the project.
  write(proj, "backend/src/pipeline/Rules.java", "class Rules { int limit = 5; }\n");
  sh(proj, "commit", "--quiet", "-am", "bob: limit 5");
  assert.equal(JSON.parse(stop().stdout).decision, "block");
});

test("brain bookkeeping doesn't silence the Stop reminder; a journal entry or a proposal does", async () => {
  // A brain of its own: the other tests here save things as the same people, moments ago.
  const own = fixture();
  try {
    const proj = project("stop-book"); // its files aren't committed: project code changed in every session below
    const state = stateWith("tell", "done", "number", "page-unsaved", "page", "carol-before", "carol-unsaved", "carol-saved", "erin-before", "erin-proposed");
    const stop = (session: string, brain: string, user: string) =>
      hook("stop", { session_id: session, cwd: proj, stop_hook_active: false }, { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: user, UNITAS_STATE_FILE: state }).stdout;
    const blocks = (session: string, brain: string, user: string) => assert.match(stop(session, brain, user), /^\{"decision":"block"/, `${session}: the reminder should still come`);

    // Dave sends a heads-up, closes one, reserves a decision number and edits his people page. Each
    // is a commit signed "Brain-Agent: dave", and none of them records what the session did.
    const dave = own.clone("book-dave", "dave");
    await tell({ dir: dave, user: "dave", to: "erin", text: "The staging database moves on Friday" });
    blocks("tell", dave, "dave");
    const id = await tell({ dir: own.clone("book-alice", "alice"), user: "alice", to: "dave", text: "Rename your migration to V4" });
    sh(dave, "pull", "--quiet", "--ff-only", "origin", "main");
    await done({ dir: dave, user: "dave", id });
    blocks("done", dave, "dave");
    await reserveDecision({ dir: dave, user: "dave", title: "Keep the reminder honest" });
    blocks("number", dave, "dave");
    write(dave, "brain/people/dave.md", readText(dave, "brain/people/dave.md") + "\n- Looking at the reminder\n");
    blocks("page-unsaved", dave, "dave");
    sh(dave, "commit", "--quiet", "-am", "dave: people page", "-m", "Brain-Agent: dave");
    sh(dave, "push", "--quiet", "origin", "main");
    blocks("page", dave, "dave");
    assert.equal(sh(dave, "log", "--format=%s", "--grep=^Brain-Agent: dave$").trim().split("\n").length, 4, "all four are Dave's signed commits");

    // Carol writes her journal entry: the handoff is under way, and then saved.
    const carol = own.clone("book-carol", "carol");
    blocks("carol-before", carol, "carol");
    write(carol, "brain/journal/2026-12/carol.md", `# Carol's journal, 2026-12\n${journalEntry("Carol", "2026-12-19 10:00", "changed the limit rule")}`);
    assert.equal(stop("carol-unsaved", carol, "carol"), "", "a journal entry written but not saved yet");
    sh(carol, "add", "-A");
    sh(carol, "commit", "--quiet", "-m", "carol: handoff", "-m", "Brain-Agent: carol");
    sh(carol, "push", "--quiet", "origin", "main");
    assert.equal(stop("carol-saved", carol, "carol"), "", "a saved journal entry");

    // Erin proposes a change to a shared doc: it is pushed for review on its own branch, main doesn't have it.
    const erin = own.clone("book-erin", "erin");
    blocks("erin-before", erin, "erin");
    write(erin, "brain/glossary.md", readText(erin, "brain/glossary.md")
      .replace("- **Unitas**: this shared brain.", "- **Unitas**: this shared brain.\n- **Limit rule**: at most five items per order.")
      .replace(/(## History\n(?:- .*\n)*)/, "$1- 2026-11-28 · Erin's Codex · Added the limit rule\n"));
    const r = await save({ dir: erin, user: "erin", message: "Add the limit rule to the glossary", log: quiet, noPr: true });
    assert.ok(r.branch?.startsWith("erin/"), "proposed on a branch");
    assert.equal(sh(erin, "status", "--porcelain").trim(), "");
    assert.doesNotMatch(sh(erin, "log", "--format=%s", "main"), /limit rule/, "not on main");
    assert.equal(stop("erin-proposed", erin, "erin"), "", "a proposal pushed for review");
  } finally {
    own.cleanup();
  }
});

// ---- 6: decision numbers ----

test("ledger: lines, order and append-only are checked; project log rows are read", () => {
  const a = "# Decision numbers\n\n- 0032 · 2026-12-03 · alice · Keep version 0.1.0\n";
  assert.deepEqual(ledgerIssues(a + "- 0033 · 2026-12-03 · dave · Next\n", a), []);
  assert.match(ledgerIssues(a + "- 0032 · 2026-12-03 · dave · Again\n", a).join(), /only go up/);
  assert.match(ledgerIssues("# Decision numbers\n\n- 0032 · 2026-12-03 · alice · Changed\n", a).join(), /append-only/);
  assert.match(ledgerIssues(a + "- 33 · today · x\n", a).join(), /ledger lines look like/);
  assert.equal(parseLedger(a)[0].num, 32);
  assert.equal(maxProjectNumber("| # | Decision |\n|---|---|\n| 30 | a |\n| 31 | b |\n"), 31);
  assert.deepEqual(unreservedDecisions(["brain/decisions/0031-x.md", "brain/decisions/0032-y.md", "brain/decisions/0033-z.md"], a, 32), ["brain/decisions/0033-z.md"]);
});

test("two people reserving at the same moment get different numbers, after the project's highest", async () => {
  const a = fx.clone("num-a", "dave");
  const b = fx.clone("num-b", "erin");
  const proj = project("num");
  const first = templateConfig().decisions?.firstNumber ?? 1;
  write(proj, "docs/decisions.md", `| # | Decision |\n|---|---|\n| ${first} | Earlier rule |\n| ${first + 2} | Someone's row |\n`);
  const [x, y] = await Promise.all([
    reserveDecision({ dir: a, user: "dave", title: "Dave is the main contact", projectDir: proj }),
    reserveDecision({ dir: b, user: "erin", title: "Kanban board in GitHub Projects", projectDir: proj }),
  ]);
  assert.deepEqual([x, y].sort(), [first + 3, first + 4], "after the project's highest row");
  const c = fx.clone("num-c", "alice");
  const ledger = parseLedger(readText(c, LEDGER));
  assert.deepEqual(ledger.map((e) => e.num), [first + 3, first + 4]);
  assert.equal(sh(c, "log", "-1", "--format=%(trailers:key=Brain-Agent,valueonly)").trim().length > 0, true);
});

test("save refuses a decision with an unreserved number and takes it once reserved", async () => {
  const a = fx.clone("num-save", "dave");
  const decision = (n: string) => `---
id: decision-${n}
title: "Sample"
owners: [dave]
covers: []
last_verified_commit: ""
last_verified_at: 2026-12-03
confidence: unverified
updated_by: "Dave's Claude"
status: active
---
# ${n} · Sample

## History
- 2026-12-03 · Dave's Claude · Recorded
`;
  const next = parseLedger(readText(a, LEDGER)).reduce((m, e) => Math.max(m, e.num), (templateConfig().decisions?.firstNumber ?? 1) - 1) + 1;
  const free = String(next + 5).padStart(4, "0");
  write(a, `brain/decisions/${free}-sample.md`, decision(free));
  await assert.rejects(save({ dir: a, user: "dave", message: "sample decision", log: quiet, noPr: true }), /weren't reserved/);
  sh(a, "clean", "-fdq", "brain/decisions");

  const num = await reserveDecision({ dir: a, user: "dave", title: "Sample" });
  const nnnn = String(num).padStart(4, "0");
  write(a, `brain/decisions/${nnnn}-sample.md`, decision(nnnn));
  const r = await save({ dir: a, user: "dave", message: "sample decision", log: quiet, noPr: true });
  assert.deepEqual(r.shared, [`brain/decisions/${nnnn}-sample.md`]);
});

test("the ledger can't be edited by hand through save", async () => {
  const a = fx.clone("num-hand", "dave");
  write(a, LEDGER, "# Decision numbers\n\n- 0099 · 2026-12-03 · dave · Mine\n");
  await assert.rejects(save({ dir: a, user: "dave", message: "x", log: quiet, noPr: true }), /decision-number command/);
});

// ---- 4: History conflicts ----

test("History-only conflicts keep both sides, in date order; anything else stays for a person", () => {
  const conflict = (ours: string, base: string, theirs: string) =>
    `# Doc\n- body\n\n## History\n- 2026-11-27 · Alice's Claude · Started\n<<<<<<< HEAD\n${ours}||||||| base\n${base}=======\n${theirs}>>>>>>> origin/main\n`;
  const r = resolveConflicts(conflict("- 2026-12-02 · Carol's Claude · chat nicknames\n", "", "- 2026-12-01 · Dave's Claude · Feedback\n- 2026-12-03 · Dave's Claude · More\n"));
  assert.equal(r.left, 0);
  assert.equal(r.fixed, 1);
  assert.match(r.text, /Started\n- 2026-12-01 · Dave's Claude · Feedback\n- 2026-12-02 · Carol's Claude · chat nicknames\n- 2026-12-03 · Dave's Claude · More\n$/);

  const removed = resolveConflicts(conflict("- 2026-12-02 · Carol's Claude · New\n", "- 2026-11-28 · Alice's Claude · Old\n", "- 2026-12-01 · Dave's Claude · Other\n"));
  assert.equal(removed.left, 1, "a side that removed a History line needs a person");

  const body = resolveConflicts(`# Doc\n<<<<<<< HEAD\n- the server is Ubuntu\n||||||| base\n- the server is unknown\n=======\n- the server is Debian\n>>>>>>> main\n\n## History\n`);
  assert.equal(body.left, 1, "real content conflicts are never guessed");

  const signed = resolveConflicts(`---\n<<<<<<< HEAD\nupdated_by: "Carol's Claude"\n||||||| base\nupdated_by: "Alice's Claude"\n=======\nupdated_by: "Dave's Claude"\n>>>>>>> main\n---\n`);
  assert.equal(signed.left, 0);
  assert.match(signed.text, /updated_by: "Carol's Claude"/);
});

test("refresh: a proposal stuck on History lines is merged with main and pushed, nothing lost", async () => {
  const H = "- 2026-11-27 · Alice's Claude · Sample\n";
  const carol = fx.clone("refresh-carol", "carol");
  sh(carol, "switch", "--quiet", "-c", "carol/chat-names");
  write(carol, "brain/README.md", `# How Unitas works\n- Sample rules.\n- chat nicknames are allowed.\n\n## History\n${H}- 2026-12-02 · Carol's Claude · chat nicknames\n`);
  sh(carol, "commit", "--quiet", "-am", "carol: chat nicknames", "-m", "Brain-Agent: carol");
  sh(carol, "push", "--quiet", "-u", "origin", "carol/chat-names");

  const dave = fx.clone("refresh-dave", "dave");
  write(dave, "brain/README.md", `# How Unitas works\n- Sample rules.\n\n## History\n${H}- 2026-12-01 · Dave's Claude · Library rule\n`);
  sh(dave, "commit", "--quiet", "-am", "dave: library rule", "-m", "Brain-Agent: dave");
  sh(dave, "push", "--quiet", "origin", "main");

  const alice = fx.clone("refresh-alice", "alice");
  const outcome = await refreshBranch(alice, "carol/chat-names", "alice");
  assert.equal(outcome.state, "fixed", JSON.stringify(outcome));

  const check = fx.clone("refresh-check", "erin");
  sh(check, "fetch", "--quiet", "origin", "carol/chat-names");
  const merged = sh(check, "show", "origin/carol/chat-names:brain/README.md").replace(/\r\n/g, "\n");
  assert.match(merged, /- chat nicknames are allowed\./);
  assert.match(merged, /Library rule\n- 2026-12-02 · Carol's Claude · chat nicknames\n/);
  // It now merges into main without conflicts, and Carol's own commit is untouched.
  assert.equal((await refreshBranch(alice, "carol/chat-names", "alice")).state, "clean");
  assert.match(sh(check, "log", "--format=%s", "origin/carol/chat-names"), /carol: chat nicknames/);
});

test("refresh leaves real content conflicts alone", async () => {
  const H = "\n## History\n- 2026-11-27 · Alice's Claude · Sample\n";
  const a = fx.clone("refresh-real-a", "carol");
  sh(a, "switch", "--quiet", "-c", "carol/core");
  write(a, "brain/CORE.md", `# Core\n- The server runs Ubuntu.\n${H}- 2026-12-02 · Carol's Claude · Server\n`);
  sh(a, "commit", "--quiet", "-am", "carol: server");
  sh(a, "push", "--quiet", "-u", "origin", "carol/core");
  const b = fx.clone("refresh-real-b", "dave");
  write(b, "brain/CORE.md", `# Core\n- The server runs Debian.\n${H}- 2026-12-02 · Dave's Claude · Server\n`);
  sh(b, "commit", "--quiet", "-am", "max: server");
  sh(b, "push", "--quiet", "origin", "main");
  const o = await refreshBranch(fx.clone("refresh-real-c", "alice"), "carol/core", "alice");
  assert.equal(o.state, "left");
});
