// Pushes that don't go through, said truthfully. A protected main, an account without write access,
// no connection, a lost race and a pull request that was never opened are five different things, and
// each test here builds the real situation: a real pre-receive hook, a real read-only remote, a real
// second clone, the command line as a person runs it. Nothing talks to GitHub or to any network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, readdirSync, statSync, appendFileSync, accessSync, constants } from "node:fs";
import { join, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { fixture, sh, write, readText, journalEntry, type Fixture } from "./helpers.ts";
import { codeRoot, loadConfig } from "../src/config.ts";
import { classifyPushFailure, gitSaid, isLockFailure, friendlyGitError } from "../src/git.ts";
import { save, pushWithRetry } from "../src/save.ts";
import { tell } from "../src/headsups.ts";
import { reserveDecision } from "../src/decisions.ts";
import { validateFile } from "../src/validate.ts";

let fx: Fixture;
before(() => { fx = fixture(); });
after(() => fx.cleanup());

const quiet = () => {};
const J = "brain/journal/2026-12";
const HISTORY = /(## History\n(?:- .*\n)*)/;

/** An address nothing listens on: git answers at once with its real "no connection" words, and no network is used. */
const OFFLINE = "https://127.0.0.1:1/acme/team-brain.git";

// Everything started from here gets a home folder of its own: nothing of the real home of whoever runs
// the tests is read or written.
const home = mkdtempSync(join(tmpdir(), "unitas-home-"));
const temps = [home];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A temp folder that is removed when this file's tests are done. */
function tempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `unitas-${name}-`));
  temps.push(dir);
  return dir;
}

/** The command line as a person or an agent runs it, with the brain clone and brain ID of one teammate. */
function cli(dir: string, user: string, args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [join(codeRoot, "tools", "unitas.mjs"), ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      UNITAS_SETUP_FILE: join(home, ".unitas", "setup.json"),
      UNITAS_STATE_FILE: join(home, ".unitas", "state.json"),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      TEAM_BRAIN_DIR: dir,
      TEAM_BRAIN_USER: user,
      UNITAS_DEBUG: undefined,
      ...env,
    },
  });
}

/** The `git -C "<dir>" ...` lines of a message, in order: what a person or agent would run to follow it. */
function gitSteps(message: string): { dir: string; args: string[] }[] {
  return [...message.matchAll(/git -C "([^"]+)" ([^\n,;()]+)/g)].map((m) => ({ dir: m[1], args: m[2].trim().split(/\s+/) }));
}

const failure = (p: Promise<unknown>): Promise<Error> => p.then(() => assert.fail("it should have stopped"), (e: Error) => e);
const isUserError = (e: Error) => e.constructor.name === "UserError";
const noTrace = (text: string) => assert.doesNotMatch(text, /\n\s+at .+\(.+:\d+:\d+\)|node:internal/, "no stack trace");

// ---- telling the failures apart, from what git and GitHub really print ----

test("a failed push is sorted by what GitHub and git really print", () => {
  // Captured from git 2.5x against GitHub and against a local remote.
  const samples: [string, string][] = [
    ["raced", "To github.com:acme/team-brain.git\n ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs to 'github.com:acme/team-brain.git'\nhint: Updates were rejected because the remote contains work that you do not\nhint: have locally."],
    ["raced", " ! [rejected]        HEAD -> main (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/acme/team-brain.git'"],
    ["raced", "remote: error: cannot lock ref 'refs/heads/main': is at 3f2a9c1 but expected 77b01de\n ! [remote rejected] HEAD -> main (failed to update ref)\nerror: failed to push some refs to 'https://github.com/acme/team-brain.git'"],
    ["protected", "remote: error: GH006: Protected branch update failed for refs/heads/main.\nremote: error: Changes must be made through a pull request.\nTo https://github.com/acme/team-brain.git\n ! [remote rejected] HEAD -> main (protected branch hook declined)\nerror: failed to push some refs to 'https://github.com/acme/team-brain.git'"],
    ["protected", "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - Changes must be made through a pull request.\n ! [remote rejected] HEAD -> main (push declined due to repository rule violations)\nerror: failed to push some refs to 'https://github.com/acme/team-brain.git'"],
    ["protected", "remote: error: GH006: Protected branch update failed for refs/heads/main.        \nTo /tmp/x/remote.git\n ! [remote rejected] HEAD -> main (pre-receive hook declined)"],
    ["denied", "remote: Permission to acme/team-brain.git denied to mia.\nfatal: unable to access 'https://github.com/acme/team-brain.git/': The requested URL returned error: 403"],
    ["denied", "ERROR: Permission to acme/team-brain.git denied to mia.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists."],
    ["denied", "remote: Write access to repository not granted.\nfatal: unable to access 'https://github.com/acme/team-brain.git/': The requested URL returned error: 403"],
    ["denied", "ERROR: The key you are authenticating with has been marked as read only.\nfatal: Could not read from remote repository."],
    ["denied", "remote: Repository not found.\nfatal: repository 'https://github.com/acme/team-brain.git/' not found"],
    ["denied", "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/team-brain.git/'"],
    ["denied", "fatal: could not read Username for 'https://github.com': terminal prompts disabled"],
    ["denied", "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."],
    ["denied", "error: unable to create temporary object directory\nerror: remote unpack failed: unable to start object transaction\nTo /tmp/x/remote.git\n ! [remote rejected] HEAD -> main (unpacker error)\nerror: failed to push some refs to '/tmp/x/remote.git'"],
    ["offline", "fatal: unable to access 'https://github.com/acme/team-brain.git/': Could not resolve host: github.com"],
    ["offline", "ssh: Could not resolve hostname github.com: Temporary failure in name resolution\nfatal: Could not read from remote repository."],
    ["offline", "ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository."],
    ["offline", "ssh: connect to host github.com port 22: No route to host\nfatal: Could not read from remote repository."],
    ["offline", "fatal: unable to access 'https://127.0.0.1:1/x.git/': Failed to connect to 127.0.0.1:1 after 0 ms: Could not connect to server"],
    ["offline", "fatal: unable to access 'https://github.com/acme/team-brain.git/': OpenSSL SSL_connect: Connection was reset in connection to github.com:443"],
    ["other", "fatal: '/tmp/x/gone.git' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists."],
    ["other", ""],
  ];
  for (const [kind, stderr] of samples) assert.equal(classifyPushFailure(stderr), kind, stderr.split("\n")[0]);
  assert.equal(classifyPushFailure("", true), "offline", "a push that ran into the time limit");
  // A folder or commit that merely holds the digits 403 is not a refusal.
  assert.equal(classifyPushFailure(" ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs to '/tmp/403/remote.git'"), "raced");

  // The one line that ends a message: GitHub's own reason when there is one, else git's.
  assert.equal(gitSaid(samples[3][1]), "GH006: Protected branch update failed for refs/heads/main.");
  assert.equal(gitSaid(samples[6][1]), "Permission to acme/team-brain.git denied to mia.");
  assert.equal(gitSaid(samples[0][1]), "[rejected] HEAD -> main (fetch first)");
  assert.equal(gitSaid(samples[15][1]), "unable to access 'https://github.com/acme/team-brain.git/': Could not resolve host: github.com");
  assert.equal(gitSaid(""), "git gave no reason");
});

test("another git command's lock is told apart from a folder that may not be written to", () => {
  // Real output of `git fetch` and `git add` while another command holds the lock.
  const refLock = "error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/home/mia/brain/.git/refs/remotes/origin/main.lock': File exists.\n\nAnother git process seems to be running in this repository, or the lock file may be stale";
  const indexLock = "fatal: Unable to create '/home/mia/brain/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository, or the lock file may be stale";
  assert.ok(isLockFailure(refLock));
  assert.ok(isLockFailure(new Error(`git add -- brain/people/mia.md failed: ${indexLock}`)));
  assert.ok(isLockFailure("error: cannot lock ref 'refs/remotes/origin/main': is at 3f2a9c1 but expected 77b01de"));
  // Waiting doesn't help when the clone can't be written to at all (an agent's sandbox, a read-only disk).
  const sandbox = "fatal: Unable to create '/home/mia/brain/.git/index.lock': Read-only file system";
  assert.ok(!isLockFailure(sandbox));
  assert.ok(!isLockFailure("fatal: Unable to create '/home/mia/brain/.git/index.lock': Permission denied"));
  assert.ok(!isLockFailure("fatal: Author identity unknown"));

  // What the command line prints for each, instead of a stack trace.
  assert.equal(
    friendlyGitError(new Error(`git add -- brain/people/mia.md failed: ${indexLock}`)),
    "another git or Unitas command is using the brain clone right now. Wait a moment and run it again; if it keeps happening, a crashed command left a .lock file behind: delete the one the next line names.\n  git add -- brain/people/mia.md failed: fatal: Unable to create '/home/mia/brain/.git/index.lock': File exists.",
  );
  assert.equal(friendlyGitError(new Error("git fetch failed: error: cannot lock ref 'refs/remotes/origin/main': is at 3f2a9c1 but expected 77b01de")), "another git or Unitas command is using the brain clone right now. Wait a moment and run it again.");
  assert.match(friendlyGitError(new Error(`git add -- x failed: ${sandbox}`)) ?? "", /^the brain clone couldn't be written to\./);
});

// ---- a protected main ----

/**
 * Makes the stand-in GitHub refuse pushes to main the way a protected branch does (GitHub's own
 * words, from a real pre-receive hook) and returns a counter of the pushes it refused. Other
 * branches still go through, as on GitHub.
 */
function protectMain(remote: string): () => number {
  const log = join(remote, "refused-pushes.log");
  const hook = join(remote, "hooks", "pre-receive");
  mkdirSync(join(remote, "hooks"), { recursive: true });
  writeFileSync(
    hook,
    [
      "#!/bin/sh",
      "while read old new ref; do",
      '  if [ "$ref" = "refs/heads/main" ]; then',
      "    echo refused >> refused-pushes.log",
      '    echo "error: GH006: Protected branch update failed for refs/heads/main." >&2',
      '    echo "error: Changes must be made through a pull request." >&2',
      "    exit 1",
      "  fi",
      "done",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(hook, 0o755);
  return () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
}

test("a protected main: save, tell and decision-number each stop at once, say so, and exit 1", () => {
  const fxp = fixture();
  try {
    const dir = fxp.clone("dave-laptop", "dave");
    const refused = protectMain(fxp.remote);
    const mainBefore = sh(fxp.remote, "rev-parse", "main");
    const sentence = /GitHub refused the push because the main branch of acme\/team-brain is protected\. Unitas needs teammates to push to that branch directly \(people pages, journals, heads-ups, decision numbers\)\. Ask an admin of acme\/team-brain to allow direct pushes to main; nothing is wrong on your machine\./;

    write(dir, `${J}/dave.md`, `# Dave's journal, 2026-12\n${journalEntry("Dave", "2026-12-05 17:00", "handoff behind a protected main")}`);
    const s = cli(dir, "dave", ["save", "-m", "handoff"]);
    assert.equal(s.status, 1, s.stdout + s.stderr);
    assert.match(s.stderr, /^Unitas: GitHub refused the push because the main branch of acme\/team-brain is protected\./);
    assert.match(s.stderr, sentence);
    assert.match(s.stderr, /\nGitHub said: GH006: Protected branch update failed for refs\/heads\/main\.\n/);
    assert.match(s.stderr, /What you saved is committed in the brain clone on this machine; the next save that gets through pushes it\./);
    assert.doesNotMatch(s.stdout + s.stderr, /offline|kept changing|Saved to main/);
    noTrace(s.stderr);
    assert.equal(refused(), 1, "one push, no retries");
    assert.match(sh(dir, "log", "-1", "--format=%s"), /^dave: handoff$/m, "the entry is committed in the clone, not lost");

    const t = cli(dir, "dave", ["tell", "erin", "Main is protected, nothing arrives"]);
    assert.equal(t.status, 1, t.stdout + t.stderr);
    assert.match(t.stderr, /^Unitas: couldn't send it: GitHub refused the push because the main branch/);
    assert.match(t.stderr, sentence);
    assert.doesNotMatch(t.stdout + t.stderr, /kept changing|sent to erin/);
    noTrace(t.stderr);
    assert.equal(refused(), 2, "one push, no retries");

    const n = cli(dir, "dave", ["decision-number", "Use Postgres"]);
    assert.equal(n.status, 1, n.stdout + n.stderr);
    assert.match(n.stderr, /^Unitas: couldn't reserve a number: GitHub refused the push because the main branch/);
    assert.match(n.stderr, sentence);
    assert.doesNotMatch(n.stdout + n.stderr, /kept changing|is reserved for you/);
    noTrace(n.stderr);
    assert.equal(refused(), 3, "one push, no retries");

    assert.equal(sh(fxp.remote, "rev-parse", "main"), mainBefore, "nothing reached main");
    assert.equal(sh(dir, "worktree", "list").trim().split("\n").length, 1, "no worktree left behind");
  } finally {
    fxp.cleanup();
  }
});

// ---- no write access ----

/** Takes away (or gives back) the right to write anywhere in a folder: a remote this account may read but not push to. */
function writable(dir: string, yes: boolean): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) writable(p, yes);
    else chmodSync(p, yes ? 0o644 : 0o444);
  }
  chmodSync(dir, yes ? 0o755 : 0o555);
}

// File permissions mean nothing on Windows, and nothing to root.
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;

test("a remote this account may not write to: save, tell and decision-number say so, not 'offline'", { skip: !canLock && "needs file permissions" }, async (t) => {
  const fxr = fixture();
  t.after(() => fxr.cleanup());
  const dir = fxr.clone("mia-laptop", "erin");
  write(dir, `${J}/erin.md`, `# Erin's journal, 2026-12\n${journalEntry("Erin", "2026-12-05 18:00", "first save without access")}`);
  writable(fxr.remote, false);
  try {
    const said: string[] = [];
    const e = await failure(save({ dir, user: "erin", message: "people page", log: (s) => said.push(s), noPr: true }));
    assert.ok(isUserError(e), e.stack);
    assert.match(e.message, /^GitHub refused the push: this account has no write access to acme\/team-brain\. Ask the owner to add you \(https:\/\/github\.com\/acme\/team-brain\/settings\/access\), accept the invitation, and check who you are logged in as with: gh auth status\n/);
    assert.match(e.message, /What you saved is committed in the brain clone on this machine/);
    assert.doesNotMatch(e.message + said.join("\n"), /offline|kept changing/);
    assert.match(sh(dir, "log", "-1", "--format=%s"), /^erin: people page$/m);

    const t = await failure(tell({ dir, user: "erin", to: "alice", text: "Did this arrive?" }));
    assert.ok(isUserError(t), t.stack);
    assert.match(t.message, /^couldn't send it: GitHub refused the push: this account has no write access to acme\/team-brain\./);

    const n = await failure(reserveDecision({ dir, user: "erin", title: "Use Postgres" }));
    assert.ok(isUserError(n), n.stack);
    assert.match(n.message, /^couldn't reserve a number: GitHub refused the push: this account has no write access to acme\/team-brain\./);
  } finally {
    writable(fxr.remote, true);
  }
  // Once the owner has added them, the commit that waited in the clone goes up with the next save.
  const r = await save({ dir, user: "erin", message: "again", log: quiet, noPr: true });
  assert.ok(r.pushed);
  assert.match(sh(fxr.remote, "show", `main:${J}/erin.md`), /first save without access/);
});

// ---- a lost race, no connection, and anything else ----

test("a teammate pushed first: the save puts its commit on top of theirs and pushes", async () => {
  const dave = fx.clone("race-dave", "dave");
  const erin = fx.clone("race-erin", "erin");
  write(erin, `${J}/erin.md`, `# Erin's journal, 2026-12\n${journalEntry("Erin", "2026-12-05 09:00", "pushed first")}`);
  assert.ok((await save({ dir: erin, user: "erin", message: "first", log: quiet, noPr: true })).pushed);
  write(dave, `${J}/dave.md`, `# Dave's journal, 2026-12\n${journalEntry("Dave", "2026-12-05 09:01", "pushed second")}`);
  const r = await save({ dir: dave, user: "dave", message: "second", log: quiet, noPr: true });
  assert.ok(r.committed && r.pushed);
  sh(dave, "fetch", "--quiet", "origin");
  assert.deepEqual(sh(dave, "log", "-2", "--format=%s", "origin/main").trim().split("\n"), ["dave: second", "erin: first"]);
  assert.equal(sh(dave, "rev-list", "--merges", "-1", "origin/main").trim(), "", "on top of theirs, not merged");
});

test("when main moves every time: the save stops with what GitHub last said, and the commit waits in the clone", async () => {
  const dave = fx.clone("moving-dave", "dave");
  const erin = fx.clone("moving-erin", "erin");
  appendFileSync(join(erin, `${J}/erin.md`), journalEntry("Erin", "2026-12-05 09:30", "main moves"));
  assert.ok((await save({ dir: erin, user: "erin", message: "moves", log: quiet, noPr: true })).pushed);
  appendFileSync(join(dave, `${J}/dave.md`), journalEntry("Dave", "2026-12-05 09:31", "one try only"));
  sh(dave, "commit", "--quiet", "-am", "dave: one try", "-m", "Brain-Agent: dave");
  // One try, and that one is refused because Erin's commit is missing here.
  const e = await failure(pushWithRetry(dave, quiet, 1, "dave"));
  assert.ok(isUserError(e), e.stack);
  assert.match(e.message, /^main kept changing while pushing, or GitHub keeps refusing the push\. The last thing it said: \[rejected\] HEAD -> main \((?:fetch first|non-fast-forward)\)\n/);
  assert.match(e.message, /What you saved is committed in the brain clone on this machine; the next save that gets through pushes it\. Try again in a minute\.$/);
  assert.equal(await pushWithRetry(dave, quiet, 8, "dave"), true);
});

test("a lock in the clone that stays while main has moved: the save names the lock as the reason, not main", async () => {
  const dave = fx.clone("held-dave", "dave");
  const erin = fx.clone("held-erin", "erin");
  appendFileSync(join(erin, `${J}/erin.md`), journalEntry("Erin", "2026-12-05 09:40", "main moves once more"));
  assert.ok((await save({ dir: erin, user: "erin", message: "moves again", log: quiet, noPr: true })).pushed);
  appendFileSync(join(dave, `${J}/dave.md`), journalEntry("Dave", "2026-12-05 09:41", "behind a lock"));
  sh(dave, "commit", "--quiet", "-am", "dave: behind a lock", "-m", "Brain-Agent: dave");
  const lock = join(dave, ".git", "index.lock");
  writeFileSync(lock, "");
  try {
    const e = await failure(pushWithRetry(dave, quiet, 2, "dave"));
    assert.ok(isUserError(e), e.stack);
    assert.match(e.message, /^another git or Unitas command kept using the brain clone, so your commit couldn't be put on top of main\.\n/);
    assert.doesNotMatch(e.message, /main kept changing/);
  } finally {
    rmSync(lock, { force: true });
  }
  assert.equal(await pushWithRetry(dave, quiet, 8, "dave"), true);
});

test("a push that fails for a reason nobody planned for is not called 'offline'", async () => {
  const a = fx.clone("gone-carol", "carol");
  sh(a, "remote", "set-url", "origin", join(fx.root, "moved-away.git"));
  write(a, `${J}/carol.md`, `# Carol's journal, 2026-12\n${journalEntry("Carol", "2026-12-05 12:00", "the remote is gone")}`);
  const said: string[] = [];
  const e = await failure(save({ dir: a, user: "carol", message: "gone", log: (s) => said.push(s), noPr: true }));
  assert.ok(isUserError(e), e.stack);
  assert.match(e.message, /^the push to main failed, and git said: '.*moved-away\.git' does not appear to be a git repository\n/);
  assert.match(e.message, /What you saved is committed in the brain clone on this machine/);
  assert.doesNotMatch(said.join("\n") + e.message, /offline/);
  // Put right again, the next save pushes what waited.
  sh(a, "remote", "set-url", "origin", fx.remote);
  assert.ok((await save({ dir: a, user: "carol", message: "back", log: quiet, noPr: true })).pushed);
  assert.match(sh(fx.remote, "show", `main:${J}/carol.md`), /the remote is gone/);
});

test("offline with a shared doc in the save: own files are committed here, the edit stays, no branch is left", async () => {
  const a = fx.clone("train-bob", "bob");
  sh(a, "remote", "set-url", "origin", OFFLINE);
  const glossary = readText(a, "brain/glossary.md");
  const edited = glossary.replace("- **Unitas**: this shared brain.", "- **Unitas**: this shared brain.\n- **RMA**: return merchandise authorisation.").replace(HISTORY, "$1- 2026-12-05 · Bob's Claude · Added RMA\n");
  write(a, "brain/glossary.md", edited);
  write(a, `${J}/bob.md`, `# Bob's journal, 2026-12\n${journalEntry("Bob", "2026-12-05 08:00", "written on the train")}`);
  const before = sh(a, "rev-parse", "HEAD").trim();

  const e = await failure(save({ dir: a, user: "bob", message: "Add RMA", log: quiet, noPr: true }));
  assert.ok(isUserError(e), e.stack);
  assert.equal(e.message, "offline: your own page and journal are saved on this machine; save again when you are online to propose brain/glossary.md.");
  // The journal is committed, the glossary edit is untouched, and nothing else is left lying around.
  assert.equal(sh(a, "rev-parse", "HEAD~1").trim(), before);
  assert.equal(sh(a, "show", "--format=", "--name-only", "HEAD").trim(), `${J}/bob.md`);
  assert.equal(readText(a, "brain/glossary.md"), edited);
  assert.equal(sh(a, "status", "--porcelain").trim(), "M brain/glossary.md");
  assert.equal(sh(a, "branch", "--list", "bob/*").trim(), "", "no orphan proposal branch");
  assert.equal(sh(a, "worktree", "list").trim().split("\n").length, 1);

  // Still offline, with nothing of their own to save this time: the edit simply stays where it is.
  const again = await failure(save({ dir: a, user: "bob", message: "Add RMA", log: quiet, noPr: true }));
  assert.equal(again.message, "offline: nothing was proposed, and your edit to brain/glossary.md is still in the brain clone; save again when you are online.");
  assert.equal(sh(a, "branch", "--list", "bob/*").trim(), "");

  // Back online: one save proposes the glossary and pushes the journal that waited.
  sh(a, "remote", "set-url", "origin", fx.remote);
  const r = await save({ dir: a, user: "bob", message: "Add RMA", log: quiet, noPr: true });
  assert.ok(r.branch?.startsWith("bob/add-rma") && r.pushed);
  assert.match(sh(a, "show", `origin/${r.branch}:brain/glossary.md`), /RMA/);
  assert.match(sh(a, "show", `origin/main:${J}/bob.md`), /written on the train/);
  assert.equal(sh(a, "status", "--porcelain").trim(), "");
});

// ---- the summary goes into GitHub's history too ----

test("a secret in the -m summary stops the save before anything is committed", async () => {
  const a = fx.clone("summary-carol", "carol");
  appendFileSync(join(a, `${J}/carol.md`), journalEntry("Carol", "2026-12-05 13:00", "rotated the deploy token"));
  const token = "gh" + "p_" + "Z9".repeat(20);
  const before = sh(a, "rev-parse", "HEAD");
  const e = await failure(save({ dir: a, user: "carol", message: `rotated ${token}`, log: quiet, noPr: true }));
  assert.ok(isUserError(e), e.stack);
  assert.match(e.message, /^nothing was saved\. Fix these first:\n {2}✗ the -m summary: looks like a GitHub token \(ghp_…\*{8}\); leave it out\. The summary becomes the commit message, which stays in GitHub's history$/);
  assert.ok(!e.message.includes(token), "the message doesn't repeat the secret");
  assert.equal(sh(a, "rev-parse", "HEAD"), before);
  assert.ok(!sh(a, "log", "--all", "--format=%B").includes(token));
  // The same save with a clean summary goes through.
  assert.ok((await save({ dir: a, user: "carol", message: "rotated the deploy token", log: quiet, noPr: true })).pushed);
});

// ---- a proposal without a pull request ----

const posix = process.platform !== "win32"; // the stand-in gh is a shell script; Windows only runs a gh.exe

/** A stand-in for the GitHub CLI that answers the way `mode` says and writes down how it was called. */
function fakeGh(): { bin: string; env: (mode: "fails" | "opens" | "lists-none") => Record<string, string>; calls: () => string } {
  const bin = tempDir("gh");
  const log = join(bin, "calls.log");
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      'echo "$*" >> "$UNITAS_TEST_GH_LOG"',
      'case "$UNITAS_TEST_GH" in',
      "  fails)",
      // What gh prints with a token GitHub no longer accepts.
      '    echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2',
      '    echo "Try authenticating with:  gh auth login" >&2',
      "    exit 1;;",
      "  opens)",
      `    if [ "$1 $2" = "pr list" ]; then echo '[{"url":"https://github.com/acme/team-brain/pull/7"}]'; else echo "https://github.com/acme/team-brain/pull/7"; fi;;`,
      '  lists-none) echo "[]";;',
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "gh"), 0o755);
  return {
    bin,
    env: (mode) => ({ PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, UNITAS_TEST_GH: mode, UNITAS_TEST_GH_LOG: log }),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
  };
}

/** A PATH that has git and nothing else, so `gh` is truly not installed there. */
function pathWithoutGh(): string {
  const bin = tempDir("nogh");
  const real = (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "git")).find((p) => {
    try { accessSync(p, constants.X_OK); return true; } catch { return false; }
  });
  assert.ok(real, "git is on PATH");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  return bin;
}

function editGlossary(dir: string, term: string, who: string): void {
  write(dir, "brain/glossary.md", readText(dir, "brain/glossary.md").replace("- **Unitas**: this shared brain.", `- **Unitas**: this shared brain.\n- **${term}**: a term for the test.`).replace(HISTORY, `$1- 2026-12-05 · ${who}'s Claude · Added ${term}\n`));
}

test("gh fails: 'NOT opened' with the link, no verdict, exit 1, and the person's own files are still saved", { skip: !posix && "the stand-in gh is a shell script" }, () => {
  const gh = fakeGh();
  const dir = fx.clone("nopr-dave", "dave");
  editGlossary(dir, "EVA", "Dave");
  appendFileSync(join(dir, `${J}/dave.md`), journalEntry("Dave", "2026-12-05 14:00", "glossary and journal in one save"));
  const r = cli(dir, "dave", ["save", "-m", "Add EVA to the glossary"], gh.env("fails"));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^Pushed, but the pull request was NOT opened\. Open it here: https:\/\/github\.com\/acme\/team-brain\/compare\/main\.\.\.dave\/add-eva-to-the-glossary-[a-z0-9]{4}\?expand=1$/m);
  assert.match(r.stdout, /^Until it is open, nobody reviews or merges brain\/glossary\.md \(gh said: HTTP 401: Bad credentials \(https:\/\/api\.github\.com\/graphql\)\)\.$/m);
  assert.doesNotMatch(r.stdout, /merges by itself|needs a person|for review/, "no verdict and no 'proposed for review' without a pull request");
  noTrace(r.stderr);
  // The proposal branch is on GitHub, and the personal part was not held back by the missing pull request.
  const branch = /compare\/main\.\.\.(dave\/[a-z0-9-]+)\?/.exec(r.stdout)![1];
  assert.match(sh(fx.remote, "show", `${branch}:brain/glossary.md`), /EVA/);
  assert.match(r.stdout, new RegExp(`^Saved to main: ${J}/dave\\.md$`, "m"));
  assert.match(sh(fx.remote, "show", `main:${J}/dave.md`), /glossary and journal in one save/);
  assert.match(gh.calls(), new RegExp(`^pr create --repo acme/team-brain --base main --head ${branch} --title dave: Add EVA to the glossary --body Proposed by \\*\\*Dave's agent\\*\\*`, "m"));
  assert.equal(sh(dir, "status", "--porcelain").trim(), "");

  // Updating that branch later, while GitHub still lists no pull request for it: the same honesty.
  editGlossary(dir, "EVM", "Dave");
  const u = cli(dir, "dave", ["save", "-m", "Add EVM too", "--branch", branch], gh.env("lists-none"));
  assert.equal(u.status, 1, u.stdout + u.stderr);
  assert.match(u.stdout, new RegExp(`^Updated ${branch}, but found no open pull request for it\\. See or open it here: https://github\\.com/acme/team-brain/compare/main\\.\\.\\.${branch}\\?expand=1$`, "m"));
  assert.match(u.stdout, /\(gh lists none for this branch\)\.$/m);
  assert.doesNotMatch(u.stdout, /merges by itself|needs a person/);
  assert.match(gh.calls(), new RegExp(`^pr list --repo acme/team-brain --head ${branch} --state open --json url --limit 1$`, "m"));
});

test("gh is not installed: the same 'NOT opened' result, with that reason", { skip: !posix && "needs a PATH built from shell scripts" }, () => {
  const dir = fx.clone("nogh-erin", "erin");
  editGlossary(dir, "COGS", "Erin");
  const r = cli(dir, "erin", ["save", "-m", "Add COGS"], { PATH: pathWithoutGh() });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^Pushed, but the pull request was NOT opened\. Open it here: https:\/\/github\.com\/acme\/team-brain\/compare\/main\.\.\.erin\/add-cogs-[a-z0-9]{4}\?expand=1$/m);
  assert.match(r.stdout, /^Until it is open, nobody reviews or merges brain\/glossary\.md \(the GitHub CLI, gh, isn't installed\)\.$/m);
  assert.doesNotMatch(r.stdout, /merges by itself|needs a person|for review/);
  noTrace(r.stderr);
});

test("a brain that still has the template's placeholder repo: gh is never called, and the save says why nothing was opened", { skip: !posix && "the stand-in gh is a shell script" }, () => {
  const fxt = fixture();
  try {
    // A copy of the template that someone cloned and started using before running init.
    const seed = fxt.clone("template-seed", "alice");
    const config = JSON.parse(readText(seed, "unitas.config.json"));
    config.brainRepo = "your-org/your-team-brain";
    write(seed, "unitas.config.json", JSON.stringify(config, null, 2) + "\n");
    sh(seed, "commit", "--quiet", "-am", "back to the template's config");
    sh(seed, "push", "--quiet", "origin", "main");

    const gh = fakeGh();
    const dir = fxt.clone("uninit-dave", "dave");
    // The clone's address is a GitHub one, as on a real machine; git is told to reach it in the temp folder.
    sh(dir, "config", `url.${fxt.remote}.insteadOf`, "https://github.com/dave-co/brain.git");
    sh(dir, "remote", "set-url", "origin", "https://github.com/dave-co/brain.git");
    editGlossary(dir, "EVA", "Dave");
    const r = cli(dir, "dave", ["save", "-m", "Add EVA"], gh.env("opens"));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /^Pushed, but the pull request was NOT opened\. Open it here: https:\/\/github\.com\/dave-co\/brain\/compare\/main\.\.\.dave\/add-eva-[a-z0-9]{4}\?expand=1$/m);
    assert.match(r.stdout, /\(unitas\.config\.json still names the template's placeholder repo; run init\)\.$/m);
    assert.doesNotMatch(r.stdout, /merges by itself|needs a person|your-org/);
    assert.doesNotMatch(gh.calls(), /pr create/, "never a pull request on the placeholder repository, which is someone else's if it exists");

    // Without a GitHub address to build the link from, it says where to look instead of guessing one.
    sh(dir, "remote", "set-url", "origin", fxt.remote);
    editGlossary(dir, "EVM", "Dave");
    const local = cli(dir, "dave", ["save", "-m", "Add EVM"], gh.env("opens"));
    assert.equal(local.status, 1, local.stdout + local.stderr);
    assert.match(local.stdout, /^Pushed, but the pull request was NOT opened\. Open it on GitHub, from the branch dave\/add-evm-[a-z0-9]{4}$/m);
  } finally {
    fxt.cleanup();
  }
});

test("gh opens the pull request: the verdict comes with its link, and a change that needs a person says who else can merge it", { skip: !posix && "the stand-in gh is a shell script" }, () => {
  const gh = fakeGh();
  const dir = fx.clone("pr-carol", "carol");
  editGlossary(dir, "AOV", "Carol");
  const routine = cli(dir, "carol", ["save", "-m", "Add AOV"], gh.env("opens"));
  assert.equal(routine.status, 0, routine.stdout + routine.stderr);
  assert.match(routine.stdout, /^Proposed brain\/glossary\.md for review on carol\/add-aov-[a-z0-9]{4}: https:\/\/github\.com\/acme\/team-brain\/pull\/7$/m);
  assert.match(routine.stdout, /^It's a routine change: it merges by itself once the checks are green \(about a minute\)\.$/m);
  assert.doesNotMatch(routine.stdout, /NOT opened|No teammate around/);

  // CORE holds what every agent reads first: that waits for a person.
  write(dir, "brain/CORE.md", readText(dir, "brain/CORE.md").replace("people review every change.", "people review every change.\n- Orders ship from Vienna.").replace(HISTORY, "$1- 2026-12-05 · Carol's Claude · Shipping\n"));
  const waits = cli(dir, "carol", ["save", "-m", "Core: shipping"], gh.env("opens"));
  assert.equal(waits.status, 0, waits.stdout + waits.stderr);
  assert.match(waits.stdout, /^It needs a person's review, because:\n {2}- `CORE\.md` holds the rules and facts every agent reads first\nNo teammate around\? A person can merge it on GitHub: https:\/\/github\.com\/acme\/team-brain\/pull\/7$/m);

  // Updating an open proposal finds its pull request again and gives the verdict with it.
  const branch = /for review on (carol\/add-aov-[a-z0-9]{4}):/.exec(routine.stdout)![1];
  editGlossary(dir, "LTV", "Carol");
  const update = cli(dir, "carol", ["save", "-m", "Add LTV too", "--branch", branch], gh.env("opens"));
  assert.equal(update.status, 0, update.stdout + update.stderr);
  assert.match(update.stdout, new RegExp(`^Updated proposal ${branch}: https://github\\.com/acme/team-brain/pull/7$`, "m"));
  assert.match(update.stdout, /routine change: it merges by itself/);
});

// ---- one person, two machines ----

const person = (id: string, name: string, focus: string, recent: string) =>
  `---\nid: ${id}\nname: ${name}\narea: "sample area"\nfocus: "${focus}"\nclaims: []\nblockers: []\nupdated: 2026-12-05\n---\n# ${name}\n\n## Current focus\n${focus}\n\n## Recent\n${recent}\n## Open threads\n\n## Questions\n`;

test("the same person saving from two machines: both journals survive, in an order main accepts, and later saves work", async () => {
  // Carol's journal for the month exists before either machine writes today.
  const first = fx.clone("two-seed", "carol");
  const path = "brain/journal/2026-10/carol.md";
  write(first, path, `# Carol's journal, 2026-10\n${journalEntry("Carol", "2026-10-01 09:00", "before either machine")}`);
  assert.ok((await save({ dir: first, user: "carol", message: "october", log: quiet, noPr: true })).pushed);

  const laptop = fx.clone("two-laptop", "carol");
  const desktop = fx.clone("two-desktop", "carol");
  // Each machine writes the journal AND changes the people page.
  appendFileSync(join(laptop, path), journalEntry("Carol", "2026-10-02 10:00", "laptop work"));
  write(laptop, "brain/people/carol.md", person("carol", "Carol", "Checkout on the laptop", "- 2026-10-02 laptop: cart rounding\n"));
  appendFileSync(join(desktop, path), journalEntry("Carol", "2026-10-02 09:30", "desktop work") + journalEntry("Carol", "2026-10-02 11:00", "more desktop work"));
  const desktopPage = person("carol", "Carol", "Checkout on the desktop", "- 2026-10-02 desktop: tax table\n");
  write(desktop, "brain/people/carol.md", desktopPage);

  // The laptop saves first.
  assert.ok((await save({ dir: laptop, user: "carol", message: "laptop handoff", log: quiet, noPr: true })).pushed);
  const afterLaptop = sh(fx.remote, "rev-parse", "main").trim();
  const laptopJournal = sh(fx.remote, "show", `main:${path}`);

  // The desktop's save meets both files changed on main, and goes through all the same.
  const r = await save({ dir: desktop, user: "carol", message: "desktop handoff", log: quiet, noPr: true });
  assert.ok(r.committed && r.pushed);
  assert.equal(sh(desktop, "status", "--porcelain").trim(), "");
  assert.ok(!existsSync(join(desktop, ".git", "rebase-merge")), "no rebase left open");

  const journal = sh(fx.remote, "show", `main:${path}`);
  for (const entry of ["before either machine", "laptop work", "desktop work", "more desktop work"]) assert.equal(journal.split(`- Did: ${entry}\n`).length - 1, 1, `"${entry}" is on main once`);
  assert.doesNotMatch(journal, /^(?:<{7}|={7}|>{7})/m, "no conflict markers");
  // Main's version first, the desktop's entries after it: exactly what the append-only check asks for.
  assert.ok(journal.startsWith(laptopJournal.trimEnd()));
  assert.deepEqual(validateFile(path, journal, { caps: loadConfig(desktop).caps, old: laptopJournal }), []);
  // The people page is the picture from the machine that saved last.
  assert.equal(sh(fx.remote, "show", "main:brain/people/carol.md"), desktopPage);
  assert.match(sh(fx.remote, "log", "-1", "--format=%B", "main"), /^carol: desktop handoff\n\nBrain-Agent: carol/);

  // The check GitHub runs on that push passes.
  const check = fx.clone("two-check", "alice");
  const validated = cli(check, "alice", ["validate", "--base", afterLaptop]);
  assert.equal(validated.status, 0, validated.stdout + validated.stderr);

  // Later saves work on both machines, without anyone pulling by hand: the laptop is behind again.
  appendFileSync(join(laptop, path), journalEntry("Carol", "2026-10-03 08:00", "laptop the next morning"));
  assert.ok((await save({ dir: laptop, user: "carol", message: "laptop next day", log: quiet, noPr: true })).pushed);
  appendFileSync(join(desktop, path), journalEntry("Carol", "2026-10-03 18:00", "desktop that evening"));
  assert.ok((await save({ dir: desktop, user: "carol", message: "desktop evening", log: quiet, noPr: true })).pushed);
  const later = sh(fx.remote, "show", `main:${path}`);
  assert.ok(later.startsWith(journal.trimEnd()));
  assert.match(later, /laptop the next morning[\s\S]*desktop that evening/);
  assert.equal(later.split("### ").length - 1, 6, "six entries, none twice");
});

test("two machines that each start the month's journal, one of them with two saves made offline", async () => {
  const laptop = fx.clone("month-laptop", "erin");
  const desktop = fx.clone("month-desktop", "erin");
  const path = "brain/journal/2026-09/erin.md";
  // The desktop saves twice without a connection: two commits wait in its clone.
  sh(desktop, "remote", "set-url", "origin", OFFLINE);
  write(desktop, path, `# Erin's journal, 2026-09\n${journalEntry("Erin", "2026-09-01 09:00", "desktop, offline, first")}`);
  write(desktop, "brain/people/erin.md", person("erin", "Erin", "Desktop, first", ""));
  assert.equal((await save({ dir: desktop, user: "erin", message: "offline one", log: quiet, noPr: true })).pushed, false);
  appendFileSync(join(desktop, path), journalEntry("Erin", "2026-09-01 15:00", "desktop, offline, second"));
  write(desktop, "brain/people/erin.md", person("erin", "Erin", "Desktop, second", ""));
  assert.equal((await save({ dir: desktop, user: "erin", message: "offline two", log: quiet, noPr: true })).pushed, false);

  // Meanwhile the laptop starts the same file and pushes.
  write(laptop, path, `# Erin's journal, 2026-09\n${journalEntry("Erin", "2026-09-01 12:00", "laptop, online")}`);
  write(laptop, "brain/people/erin.md", person("erin", "Erin", "Laptop", ""));
  assert.ok((await save({ dir: laptop, user: "erin", message: "laptop", log: quiet, noPr: true })).pushed);
  const laptopJournal = sh(fx.remote, "show", `main:${path}`);

  // Back online, the desktop's next save sends both waiting commits.
  sh(desktop, "remote", "set-url", "origin", fx.remote);
  appendFileSync(join(desktop, path), journalEntry("Erin", "2026-09-02 09:00", "desktop, online again"));
  const r = await save({ dir: desktop, user: "erin", message: "online again", log: quiet, noPr: true });
  assert.ok(r.pushed);
  const journal = sh(fx.remote, "show", `main:${path}`);
  assert.ok(journal.startsWith(laptopJournal.trimEnd()));
  assert.equal(journal.split("# Erin's journal, 2026-09").length - 1, 1, "one title");
  assert.match(journal, /laptop, online[\s\S]*desktop, offline, first[\s\S]*desktop, offline, second[\s\S]*desktop, online again/);
  assert.equal(journal.split("### ").length - 1, 4);
  assert.deepEqual(validateFile(path, journal, { caps: loadConfig(desktop).caps, old: laptopJournal }), []);
  assert.match(sh(fx.remote, "show", "main:brain/people/erin.md"), /focus: "Desktop, second"/);
  assert.equal(sh(desktop, "status", "--porcelain").trim(), "");
});

test("an entry that both machines wrote is on main once", async () => {
  const path = "brain/journal/2026-08/dave.md";
  const first = fx.clone("same-first", "dave");
  write(first, path, `# Dave's journal, 2026-08\n${journalEntry("Dave", "2026-08-01 09:00", "before either machine")}`);
  assert.ok((await save({ dir: first, user: "dave", message: "august", log: quiet, noPr: true })).pushed);
  const laptop = fx.clone("same-laptop", "dave");
  const desktop = fx.clone("same-desktop", "dave");
  // The same entry ends up in both clones (a synced notes folder, a copy by hand); the laptop adds one more.
  const shared = journalEntry("Dave", "2026-08-02 10:00", "written once, present twice");
  appendFileSync(join(laptop, path), shared + journalEntry("Dave", "2026-08-02 11:00", "laptop only"));
  assert.ok((await save({ dir: laptop, user: "dave", message: "laptop", log: quiet, noPr: true })).pushed);
  appendFileSync(join(desktop, path), shared);
  const r = await save({ dir: desktop, user: "dave", message: "desktop", log: quiet, noPr: true });
  assert.ok(r.pushed);
  const journal = sh(fx.remote, "show", `main:${path}`);
  assert.equal(journal.split("written once, present twice").length - 1, 1);
  assert.equal(journal.split("### ").length - 1, 3);
  assert.equal(sh(desktop, "status", "--porcelain").trim(), "");
  assert.equal(sh(desktop, "rev-list", "--count", "origin/main..HEAD").trim(), "0", "nothing waits in the clone");
});

test("a conflict that isn't in the person's own files is never guessed: the commit stays, and the printed steps finish it", async () => {
  // A hand-made commit to a shared doc on the clone's main (not something save does), and main changing the same line.
  const dave = fx.clone("hand-dave", "dave");
  const erin = fx.clone("hand-erin", "erin");
  const line = "- **SKU**: stock keeping unit, the product ID.";
  write(erin, "brain/glossary.md", readText(erin, "brain/glossary.md").replace(line, "- **SKU**: stock keeping unit; one per colour and size."));
  sh(erin, "commit", "--quiet", "-am", "erin: sku by hand", "-m", "Brain-Agent: erin");
  sh(erin, "push", "--quiet", "origin", "main");
  write(dave, "brain/glossary.md", readText(dave, "brain/glossary.md").replace(line, "- **SKU**: stock keeping unit, the ID on the shelf label."));
  sh(dave, "commit", "--quiet", "-am", "dave: sku by hand", "-m", "Brain-Agent: dave");
  const mine = sh(dave, "rev-parse", "HEAD").trim();

  const e = await failure(pushWithRetry(dave, quiet, 8, "dave"));
  assert.ok(isUserError(e), e.stack);
  assert.match(e.message, /^your unpushed brain commit and main both changed brain\/glossary\.md, and Unitas can't merge that by itself\. Nothing is lost: your commit is still in the brain clone\. To finish it by hand:\n/);
  assert.doesNotMatch(e.message, /ask a person/i);
  assert.equal(sh(dave, "rev-parse", "HEAD").trim(), mine, "the commit is as it was");
  assert.ok(!existsSync(join(dave, ".git", "rebase-merge")), "the rebase was put back");
  assert.equal(sh(dave, "status", "--porcelain").trim(), "");

  // The steps, as printed: pull (it stops at the file), decide what stays, add, continue.
  const steps = gitSteps(e.message);
  assert.deepEqual(steps.map((step) => step.args.join(" ")), ["pull --rebase origin main", "add -A", "-c core.editor=true rebase --continue"]);
  const pull = spawnSync("git", ["-C", steps[0].dir, ...steps[0].args], { encoding: "utf8" });
  assert.notEqual(pull.status, 0, "the pull stops at the file both sides changed");
  assert.match(readText(dave, "brain/glossary.md"), /^<{7} /m);
  write(dave, "brain/glossary.md", readText(dave, "brain/glossary.md").replace(/<{7} [^\n]*\n[\s\S]*>{7} [^\n]*\n/, "- **SKU**: stock keeping unit; one per colour and size, the ID on the shelf label.\n"));
  for (const step of steps.slice(1)) sh(step.dir, ...step.args);
  assert.ok(!existsSync(join(dave, ".git", "rebase-merge")), "the rebase is finished");
  assert.equal(await pushWithRetry(dave, quiet, 8, "dave"), true);
  assert.match(sh(fx.remote, "show", "main:brain/glossary.md"), /one per colour and size, the ID on the shelf label/);

  // Without knowing whose clone it is (setup pushes a people page that way), nothing is merged either.
  const laptop = fx.clone("nouser-laptop", "bob");
  const desktop = fx.clone("nouser-desktop", "bob");
  for (const [dir, focus] of [[laptop, "Laptop"], [desktop, "Desktop"]] as const) {
    write(dir, "brain/people/bob.md", person("bob", "Bob", focus, ""));
    sh(dir, "commit", "--quiet", "-am", `bob: ${focus}`, "-m", "Brain-Agent: bob");
  }
  sh(laptop, "push", "--quiet", "origin", "main");
  const unknown = await failure(pushWithRetry(desktop, quiet));
  assert.match(unknown.message, /both changed brain\/people\/bob\.md, and Unitas can't merge that by itself/);
  assert.ok(!existsSync(join(desktop, ".git", "rebase-merge")));
  // With the name, the same clone's push goes through: it is Bob's own page.
  assert.equal(await pushWithRetry(desktop, quiet, 8, "bob"), true);
  assert.match(sh(fx.remote, "show", "main:brain/people/bob.md"), /focus: "Desktop"/);
});

// ---- a lock that stays ----

test("decision-number behind a lock that never goes away: one plain sentence instead of a stack trace", async (t) => {
  const a = fx.clone("stuck-num", "dave");
  if (!existsSync(join(a, ".git", "refs", "remotes", "origin"))) return t.skip("this git doesn't keep refs as files");
  // Main moves on, so the fetch inside has to update origin/main, which needs the lock.
  await tell({ dir: fx.clone("stuck-num-other", "erin"), user: "erin", to: "alice", text: "Main moves on" });
  const lock = join(a, ".git", "refs", "remotes", "origin", "main.lock");
  writeFileSync(lock, "");
  try {
    const e = await failure(reserveDecision({ dir: a, user: "dave", title: "Behind a lock" }, 2));
    assert.ok(isUserError(e), e.stack);
    assert.equal(e.message, "couldn't reserve a number: another git or Unitas command kept using the brain clone. Try again in a moment.");
  } finally {
    rmSync(lock, { force: true });
  }
  // With the lock gone it works, also when the lock only stays for a moment.
  writeFileSync(lock, "");
  const release = setTimeout(() => rmSync(lock, { force: true }), 300);
  try {
    assert.ok((await reserveDecision({ dir: a, user: "dave", title: "After the lock" })) > 0);
  } finally {
    clearTimeout(release);
    rmSync(lock, { force: true });
  }
});
