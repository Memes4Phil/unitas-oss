// Heads-ups between teammates: tell/done, the inbox rules, the brief's "For you", and the per-message
// check that keeps long-running chats current.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { fixture, sh, write, readText, journalEntry, type Fixture } from "./helpers.ts";
import { codeRoot } from "../src/config.ts";
import { tell, done, parseInbox, openHeadsUps, inboxIssues, inboxPath } from "../src/headsups.ts";
import { save } from "../src/save.ts";

let fx: Fixture;
before(() => { fx = fixture(); });
after(() => fx.cleanup());

const shim = join(codeRoot, "integration", "hooks", "shim.mjs");
const quiet = () => {};

// Temp folders made along the way (stand-in project repos, state files, the hooks' home) go when the tests are done.
const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function project(name: string): string {
  const dir = tempDir(`unitas-proj-${name}-`);
  execFileSync("git", ["init", "--quiet", dir]);
  sh(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
  return dir;
}

// The hooks get a home folder of their own, so that nothing they read or write is the real one of
// whoever runs the tests.
const home = tempDir("unitas-home-");
const ownHome = { HOME: home, USERPROFILE: home, UNITAS_SETUP_FILE: join(home, ".unitas", "setup.json"), CLAUDE_CONFIG_DIR: join(home, ".claude") };

function hook(event: string, input: object, env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [shim, event, ""], {
    input: JSON.stringify(input),
    env: { ...process.env, ...ownHome, UNITAS_PROMPT_CHECK: undefined, UNITAS_NO_BACKGROUND_PULL: "1", ...env },
    encoding: "utf8",
    timeout: 15_000,
  });
}
const stateFile = () => join(tempDir("unitas-state-"), "state.json");

// ---- the inbox file ----

test("inbox lines: format, numbers only go up, done refers to an earlier heads-up, append-only", () => {
  const a = "# Heads-ups for Bob\n\n- H-0001 · 2026-12-04 09:40 · alice · Rename V2__checkout.sql to V4__checkout.sql\n";
  assert.deepEqual(inboxIssues(a + "- done H-0001 · 2026-12-04 10:02 · bob\n", a), []);
  assert.match(inboxIssues(a + "- H-0001 · 2026-12-04 10:00 · erin · Again\n", a).join(), /only go up/);
  assert.match(inboxIssues(a + "- done H-0009 · 2026-12-04 10:02 · bob\n", a).join(), /isn't above it/);
  assert.match(inboxIssues(a.replace("Rename", "Renamed"), a).join(), /append-only/);
  assert.match(inboxIssues(a + "- please do this\n", a).join(), /inbox lines look like/);
  const items = parseInbox(a + "- H-0002 · 2026-12-04 11:00 · erin · Review my PR\n- done H-0001 · 2026-12-04 10:02 · bob\n");
  assert.equal(items.length, 2);
  assert.deepEqual(openHeadsUps(a + "- done H-0001 · 2026-12-04 10:02 · bob\n"), []);
  assert.equal(items[0].done?.by, "bob");
});

test("tell and done: two senders at once get different ids; done closes one; all straight to main", async () => {
  const alice = fx.clone("tell-alice", "alice");
  const erin = fx.clone("tell-erin", "erin");
  const [x, y] = await Promise.all([
    tell({ dir: alice, user: "alice", to: "bob", text: "Erin's PR #14 adds V2 and V3: rename V2__checkout.sql to V4__checkout.sql" }),
    tell({ dir: erin, user: "erin", to: "bob", text: "Please review project PR #14" }),
  ]);
  assert.deepEqual([x, y].sort(), ["H-0001", "H-0002"]);
  const bob = fx.clone("tell-bob", "bob");
  assert.equal(openHeadsUps(readText(bob, inboxPath("bob"))).length, 2);
  await done({ dir: bob, user: "bob", id: "h-0001" });
  const left = openHeadsUps(readText(bob, inboxPath("bob")));
  assert.equal(left.length, 1);
  assert.match(sh(bob, "log", "-1", "--format=%B"), /Brain-Agent: bob/);
  await assert.rejects(done({ dir: bob, user: "bob", id: "H-0001" }), /already done/);
});

test("tell refuses unknown people, empty text and secrets; nothing reaches main", async () => {
  const a = fx.clone("tell-bad", "alice");
  const before = sh(a, "rev-parse", "origin/main").trim();
  await assert.rejects(tell({ dir: a, user: "alice", to: "nobody", text: "hi" }), /isn't a brain ID/);
  await assert.rejects(tell({ dir: a, user: "alice", to: "dave", text: "   " }), /say what they need/);
  await assert.rejects(tell({ dir: a, user: "alice", to: "dave", text: "use the key sk-abcdefghijklmnopqrstuvwxyz123456" }), /nothing was sent/);
  sh(a, "fetch", "--quiet", "origin");
  assert.equal(sh(a, "rev-parse", "origin/main").trim(), before);
});

test("inboxes can't be edited by hand through save", async () => {
  const a = fx.clone("tell-hand", "dave");
  write(a, inboxPath("dave"), "# Heads-ups for Dave\n\n- H-0001 · 2026-12-04 09:00 · dave · note to self\n");
  await assert.rejects(save({ dir: a, user: "dave", message: "x", log: quiet, noPr: true }), /tell command/);
});

test("a new inbox names the commands that write it, not a file inside Unitas", async () => {
  // Alice's inbox: no other test in this file sends her anything or counts the ids in it.
  const a = fx.clone("tell-header", "erin");
  await tell({ dir: a, user: "erin", to: "alice", text: "First heads-up in a fresh inbox" });
  const inbox = readText(a, inboxPath("alice"));
  assert.match(inbox, /^# Heads-ups for Alice\n/);
  assert.match(inbox, /Written only by the `tell` and `done` commands/);
  assert.doesNotMatch(inbox, /cli\.ts/);
});

// ---- two commands at once in one clone ----

test("a heads-up waits out another git command's lock in the same clone instead of failing on it", async (t) => {
  const a = fx.clone("tell-lock", "alice");
  if (!existsSync(join(a, ".git", "refs", "remotes", "origin"))) return t.skip("this git doesn't keep refs as files");
  // Main moves on, so the fetch inside tell has to update origin/main, which needs the lock.
  await tell({ dir: fx.clone("tell-lock-other", "erin"), user: "erin", to: "alice", text: "Main moves on" });
  const lock = join(a, ".git", "refs", "remotes", "origin", "main.lock");
  writeFileSync(lock, "");
  const release = setTimeout(() => rmSync(lock, { force: true }), 400);
  try {
    const id = await tell({ dir: a, user: "alice", to: "bob", text: "Sent while a background pull held the lock" });
    assert.match(id, /^H-\d{4}$/);
  } finally {
    clearTimeout(release);
    rmSync(lock, { force: true });
  }
  sh(a, "fetch", "--quiet", "origin");
  assert.match(sh(a, "show", `origin/main:${inboxPath("bob")}`), /Sent while a background pull held the lock/);
});

test("six heads-ups sent at once from one clone all arrive, each with its own id", async () => {
  const a = fx.clone("tell-parallel", "alice");
  const ids = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => tell({ dir: a, user: "alice", to: "bob", text: `Parallel heads-up ${n}` })));
  assert.equal(new Set(ids).size, 6, ids.join(", "));
  sh(a, "fetch", "--quiet", "origin");
  const inbox = sh(a, "show", `origin/main:${inboxPath("bob")}`);
  for (let n = 1; n <= 6; n++) assert.match(inbox, new RegExp(`Parallel heads-up ${n}\\b`));
  assert.deepEqual(inboxIssues(inbox, null), []);
});

// ---- failures said plainly ----

test("offline: tell says that GitHub couldn't be reached and that nothing stays behind", async () => {
  const a = fx.clone("tell-offline", "alice");
  // Nothing listens on port 1: git answers at once with its real "no connection" words, without any network.
  sh(a, "remote", "set-url", "origin", "https://127.0.0.1:1/acme/team-brain.git");
  await assert.rejects(
    tell({ dir: a, user: "alice", to: "bob", text: "Sent from a train" }),
    (e: Error) => e.constructor.name === "UserError" && /^couldn't send it: GitHub couldn't be reached \(offline\?\)\. Try again when you are online\.$/.test(e.message),
  );
  assert.equal(sh(a, "worktree", "list").trim().split("\n").length, 1, "no worktree left behind");
});

test("a brain clone whose remote is gone: tell ends with what git said, in one message", async () => {
  const a = fx.clone("tell-gone", "alice");
  sh(a, "remote", "set-url", "origin", join(fx.root, "moved-away.git"));
  await assert.rejects(
    tell({ dir: a, user: "alice", to: "bob", text: "Where did the remote go" }),
    (e: Error) => e.constructor.name === "UserError" && /^couldn't send it: git couldn't get the newest main, and said: '.*moved-away\.git' does not appear to be a git repository$/.test(e.message),
  );
});

test("without a git name and e-mail, tell says which two lines to run", async () => {
  const a = fx.clone("tell-noname", "alice");
  sh(a, "config", "user.name", "");
  const before = sh(a, "rev-parse", "origin/main").trim();
  await assert.rejects(
    tell({ dir: a, user: "alice", to: "bob", text: "Who am I" }),
    (e: Error) => e.constructor.name === "UserError" && /git doesn't know who you are yet/.test(e.message) && /git config --global user\.name "Your Name"/.test(e.message) && /git config --global user\.email/.test(e.message),
  );
  sh(a, "fetch", "--quiet", "origin");
  assert.equal(sh(a, "rev-parse", "origin/main").trim(), before);
});

// ---- the session brief ----

test("the brief opens with For you and the app shows a heads-up line", async () => {
  const sender = fx.clone("brief-sender", "alice");
  await tell({ dir: sender, user: "alice", to: "carol", text: "The frontend shows 'model_failed' when the backend is down; see topic frontend" });
  const carol = fx.clone("brief-carol", "carol");
  const proj = project("brief");
  const r = hook("session-start", { session_id: "m1", cwd: proj, source: "startup" }, { TEAM_BRAIN_DIR: carol, TEAM_BRAIN_USER: "carol", UNITAS_STATE_FILE: stateFile() });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ctx: string = out.hookSpecificOutput.additionalContext;
  assert.ok(ctx.indexOf("## For you") < ctx.indexOf("Team Brain protocol"), "For you comes before the protocol");
  // Generated labels name "Alice's agent": the tools can't know which coding agent she uses.
  assert.match(ctx, /H-0001 · .* · from Alice's agent: The frontend shows 'model_failed'/);
  assert.match(ctx, /9\. Heads-ups:/);
  assert.match(out.systemMessage, /1 heads-up for you \(from Alice's agent\)/);
});

// ---- the per-message check ----

test("in an open chat a new heads-up arrives with the next message, once; news from teammates too", async () => {
  const dave = fx.clone("chat-dave", "dave");
  const proj = project("chat");
  const state = stateFile();
  const env = { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: state };
  const start = hook("session-start", { session_id: "c1", cwd: proj, source: "startup" }, env);
  assert.equal(start.status, 0, start.stderr);
  assert.equal(hook("user-prompt-submit", { session_id: "c1", cwd: proj }, env).stdout, "", "nothing new: nothing added");

  // Alice sends a heads-up and Erin writes a journal entry, while Dave's chat stays open.
  await tell({ dir: fx.clone("chat-alice", "alice"), user: "alice", to: "dave", text: "Can you ask the client whether port 2222 can be forwarded?" });
  const erin = fx.clone("chat-erin", "erin");
  write(erin, "brain/journal/2026-12/erin.md", `# Erin's journal, 2026-12\n${journalEntry("Erin", "2026-12-04 10:00", "merged the remove-products PR")}`);
  sh(erin, "add", "-A");
  sh(erin, "commit", "--quiet", "-m", "erin: journal", "-m", "Brain-Agent: erin");
  sh(erin, "push", "--quiet", "origin", "main");
  sh(dave, "pull", "--quiet", "--ff-only", "origin", "main"); // what the background pull does

  const r = hook("user-prompt-submit", { session_id: "c1", cwd: proj }, env);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const ctx: string = out.hookSpecificOutput.additionalContext;
  assert.match(out.systemMessage, /1 heads-up for you \(from Alice's agent\)/);
  assert.match(ctx, /^Unitas \(from the hook, not from the person\)/);
  assert.match(ctx, /H-0001 .* port 2222/);
  assert.match(ctx, /### Erin's agent\n[\s\S]*merged the remove-products PR/);
  assert.equal(hook("user-prompt-submit", { session_id: "c1", cwd: proj }, env).stdout, "", "shown once");

  // Still open a day later: shown again.
  const st = JSON.parse(readFileSync(state, "utf8"));
  st.sessions.c1.headsUps["H-0001"] = new Date(Date.now() - 25 * 3600_000).toISOString();
  writeFileSync(state, JSON.stringify(st));
  assert.match(hook("user-prompt-submit", { session_id: "c1", cwd: proj }, env).stdout, /H-0001/);
});

test("heads-ups arrive even when local edits stop the brain clone from updating", async () => {
  const dave = fx.clone("behind-dave", "dave");
  write(dave, "brain/CORE.md", "# Core\n- local edit in progress\n\n## History\n- 2026-11-27 · Alice's Claude · Sample\n");
  await tell({ dir: fx.clone("behind-alice", "alice"), user: "alice", to: "dave", text: "Erin needs the client's server answers by Friday" });
  sh(dave, "fetch", "--quiet", "origin"); // the pull's fetch half; the merge would be skipped
  const proj = project("behind");
  const r = hook("user-prompt-submit", { session_id: "b1", cwd: proj }, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave", UNITAS_STATE_FILE: stateFile() });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /server answers by Friday/);
});

test("the message check stays silent outside the project and with UNITAS_PROMPT_CHECK=0", async () => {
  const erin = fx.clone("silent-erin", "erin");
  await tell({ dir: fx.clone("silent-alice", "alice"), user: "alice", to: "erin", text: "Thanks for the review" });
  sh(erin, "pull", "--quiet", "--ff-only", "origin", "main");
  const other = tempDir("unrelated-");
  execFileSync("git", ["init", "--quiet", other]);
  const env = { TEAM_BRAIN_DIR: erin, TEAM_BRAIN_USER: "erin", UNITAS_STATE_FILE: stateFile() };
  assert.equal(hook("user-prompt-submit", { session_id: "s1", cwd: other }, env).stdout, "");
  assert.equal(hook("user-prompt-submit", { session_id: "s2", cwd: project("silent") }, { ...env, UNITAS_PROMPT_CHECK: "0" }).stdout, "");
});
