// The memory upgrades: topic for the file being touched, the Stop reminder, decision numbers
// without clashes, and History conflicts fixed in open proposals.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { fixture, sh, write, readText, type Fixture } from "./helpers.ts";
import { codeRoot, loadConfig } from "../src/config.ts";
import { globToRegex, topicsFor, type Topic } from "../src/hooks/post-tool-use.ts";
import { REMINDER } from "../src/hooks/stop.ts";
import { reserveDecision, ledgerIssues, parseLedger, maxProjectNumber, unreservedDecisions, LEDGER } from "../src/decisions.ts";
import { resolveConflicts, refreshBranch } from "../src/refresh.ts";
import { save } from "../src/save.ts";

let fx: Fixture;
before(() => { fx = fixture(); });
after(() => fx.cleanup());

const shim = join(codeRoot, "integration", "hooks", "shim.mjs");
const quiet = () => {};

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

/** A stand-in for the project repo: a git repo whose remote looks like the real one. */
function project(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `unitas-proj-${name}-`));
  execFileSync("git", ["init", "--quiet", dir]);
  sh(dir, "remote", "add", "origin", "https://github.com/your-org/your-project.git");
  write(dir, "backend/src/pipeline/Rules.java", "class Rules {}\n");
  write(dir, "docs/worklog.md", "# Worklog\n");
  return dir;
}

function hook(event: string, input: object, env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [shim, event, ""], {
    input: JSON.stringify(input),
    env: { ...process.env, UNITAS_REMINDER: undefined, UNITAS_TOPICS: undefined, ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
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
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: join(mkdtempSync(join(tmpdir(), "unitas-state-")), "s.json") };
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
  const start = spawnSync(process.execPath, [shim, "session-start", ""], {
    cwd: proj,
    input: JSON.stringify({ session_id: "s1", cwd: proj, source: "compact" }),
    env: { ...process.env, ...env, UNITAS_NO_BACKGROUND_PULL: "1" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(start.status, 0, start.stderr);
  assert.match(hook("post-tool-use", input("backend/src/pipeline/Rules.java"), env).stdout, /topics\/rules.md/);
});

test("the topic hook stays silent outside the project, for brain files, and with UNITAS_TOPICS=0", () => {
  const brain = fx.clone("topic-silent", "dave");
  write(brain, "brain/topics/rules.md", TOPIC(`"**"`));
  const proj = project("silent");
  const other = mkdtempSync(join(tmpdir(), "unrelated-"));
  execFileSync("git", ["init", "--quiet", other]);
  writeFileSync(join(other, "a.txt"), "x");
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: join(mkdtempSync(join(tmpdir(), "unitas-state-")), "s.json") };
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
  const state = join(mkdtempSync(join(tmpdir(), "unitas-state-")), "s.json");
  writeFileSync(state, JSON.stringify({ sessions: { s1: { startedAt: new Date(Date.now() - 60_000).toISOString() } } }));
  const env = { TEAM_BRAIN_DIR: brain, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: state };
  const input = { session_id: "s1", cwd: proj, stop_hook_active: false };

  assert.equal(hook("stop", input, { ...env, UNITAS_REMINDER: "0" }).stdout, "");
  const r = hook("stop", input, env);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, "block");
  assert.equal(out.reason, REMINDER);
  assert.match(out.reason, /ask "Save this to the team brain\?"/);
  assert.equal(hook("stop", input, env).stdout, "", "only once per session");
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
  const first = loadConfig().decisions?.firstNumber ?? 1;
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
  const next = parseLedger(readText(a, LEDGER)).reduce((m, e) => Math.max(m, e.num), (loadConfig().decisions?.firstNumber ?? 1) - 1) + 1;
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
