// The command line as people and agents run it: the real entry (tools/unitas.mjs), in a process of
// its own, on a private machine. What is checked is what they read: stdout, stderr and the exit code.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { join, dirname, delimiter } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { fixture, sh, write, readText, journalEntry, type Fixture } from "./helpers.ts";
import { codeRoot } from "../src/config.ts";
import { LEDGER } from "../src/decisions.ts";

let fx: Fixture;
const temp: string[] = [];
before(() => { fx = fixture(); });
after(() => {
  fx.cleanup();
  for (const dir of temp) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const entry = join(codeRoot, "tools", "unitas.mjs");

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
    GH_CONFIG_DIR: join(home, ".config", "gh"),
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    UNITAS_SETUP_FILE: join(home, ".unitas", "setup.json"),
    UNITAS_STATE_FILE: join(home, ".unitas", "state.json"),
    TEAM_BRAIN_DIR: undefined,
    TEAM_BRAIN_USER: undefined,
    UNITAS_DEBUG: undefined,
    UNITAS_PULL_TIMEOUT_MS: undefined,
    UNITAS_NO_BACKGROUND_PULL: "1",
    ...env,
  };
}

/** Runs the command line. `entry` is the file to start (default: this repository's tools/unitas.mjs). */
function cli(cwd: string, env: Record<string, string | undefined>, args: string[], opts: { entry?: string; node?: string[] } = {}) {
  return spawnSync(process.execPath, [...(opts.node ?? []), opts.entry ?? entry, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
}

/** The command the way a teammate has it: tools/unitas.mjs inside their own brain clone (the fixture carries it). */
const entryIn = (clone: string) => join(clone, "tools", "unitas.mjs");

/** A git repository with the given remotes: [name, url] pairs. The URLs are never contacted. */
function repo(name: string, ...remotes: [string, string][]): string {
  const dir = tempDir(`unitas-repo-${name}-`);
  execFileSync("git", ["init", "--quiet", dir]);
  for (const [remoteName, url] of remotes) sh(dir, "remote", "add", remoteName, url);
  return dir;
}

/** What the command itself wrote to stderr, without anything Node adds about itself. */
const said = (stderr: string) => stderr.split("\n").filter((l) => !/^\(node:\d+\)|^\(Use `node /.test(l)).join("\n");

function pushJournal(clone: string, id: string, name: string, stamp: string, text: string): void {
  const path = `brain/journal/2026-12/${id}.md`;
  write(clone, path, (existsSync(join(clone, path)) ? readText(clone, path) : `# ${name}'s journal, 2026-12\n`) + journalEntry(name, stamp, text));
  sh(clone, "add", "-A");
  sh(clone, "commit", "--quiet", "-m", `${id}: handoff`, "-m", `Brain-Agent: ${id}`);
  sh(clone, "push", "--quiet", "origin", "main");
}

// ---- brief: the session start for any agent ----

test("brief is the whole session start as plain text: it pulls, shows the heads-up and the news, and remembers", () => {
  const dave = fx.clone("brief-dave", "dave");
  const alice = fx.clone("brief-alice", "alice");
  const proj = repo("brief", ["origin", "https://github.com/acme/shop.git"]);
  // Dave's machine after setup: the setup file says who he is, and no environment variable does.
  const env = machine();
  const setupFile = env.UNITAS_SETUP_FILE as string;
  mkdirSync(dirname(setupFile), { recursive: true });
  writeFileSync(setupFile, JSON.stringify({ user: "dave", dir: dave, project: "acme/shop", brain: "acme/team-brain" }, null, 2) + "\n");
  const brief = () => cli(proj, env, ["brief"], { entry: entryIn(dave) });

  // After Dave cloned, Alice sends him a heads-up and saves a journal entry.
  const told = cli(alice, machine({ TEAM_BRAIN_DIR: alice, TEAM_BRAIN_USER: "alice" }), ["tell", "dave", "Erin's PR adds V2 and V3 migrations: rename yours to V4"]);
  assert.equal(told.status, 0, told.stderr);
  assert.equal(told.stdout, "Heads-up H-0001 sent to dave. Their agent sees it with their next message or session.\n");
  pushJournal(alice, "alice", "Alice", "2099-03-01 09:00", "moved the checkout to the new API");

  const first = brief();
  assert.equal(first.status, 0, first.stderr);
  const text = first.stdout;
  assert.ok(text.startsWith("<unitas-brain>\n") && text.endsWith("</unitas-brain>\n"), "plain text, not the hook's JSON");
  assert.match(text, /## For you: 1 open heads-up from teammates\n- H-0001 · \d{4}-\d{2}-\d{2} \d{2}:\d{2} · from Alice's agent: Erin's PR adds V2 and V3 migrations: rename yours to V4\nClose one when it's handled: node ".*brief-dave\/tools\/unitas\.mjs" done H-NNNN\n/);
  // Any agent may be reading: it signs with its own name, and learns what a slash command means for it.
  assert.match(text, /^You work for Dave \(brain ID `dave`\)\. Sign brain entries with the name of the agent you are, for example "Dave's Codex"\.$/m);
  assert.doesNotMatch(text, /Sign brain entries as/);
  assert.match(text, /^Brain clone: .*brief-dave$/m);
  assert.match(text, /^Save brain changes: node ".*brief-dave\/tools\/unitas\.mjs" save -m "<short summary>"$/m);
  assert.match(text, /^Skills: \/unitas:<name> is a Claude Code slash command\. In any other agent it means: read and follow .*brief-dave\/integration\/skills\/<name>\/SKILL\.md$/m);
  assert.match(text, /## Team Brain protocol \(Unitas\)/);
  assert.match(text, /## CORE\n/);
  assert.match(text, /\| Alice \| Setting up Unitas/);
  // It pulled: Alice pushed her entry after Dave cloned.
  assert.match(text, /### Alice's agent\n- 2099-03-01 09:00 · handoff: Did: moved the checkout to the new API\n/);
  const head = sh(dave, "rev-parse", "HEAD").trim();
  assert.equal(head, sh(alice, "rev-parse", "HEAD").trim());
  // It remembered, like a session start does.
  const state = JSON.parse(readFileSync(env.UNITAS_STATE_FILE as string, "utf8"));
  assert.equal(state.lastSeenCommit, head);
  assert.match(state.lastSeenAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  // So the next brief lists only what came after it. The heads-up stays until it is closed.
  pushJournal(fx.clone("brief-erin", "erin"), "erin", "Erin", "2099-03-02 09:00", "prioritised the backlog");
  const second = brief().stdout;
  assert.match(second, /## Since your last session \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\)\n### Erin's agent\n- 2099-03-02 09:00 · handoff: Did: prioritised the backlog\n/);
  assert.doesNotMatch(second, /moved the checkout to the new API/);
  assert.match(second, /- H-0001 · /);

  // Closing it with the command the brief names takes it out of the next one.
  const closed = cli(proj, env, ["done", "H-0001"], { entry: entryIn(dave) });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.stdout, "H-0001 marked done.\n");
  assert.doesNotMatch(brief().stdout, /## For you|- H-0001 · /);
});

test("brief outside the project says so in one line and shows nothing from the brain", () => {
  const dave = fx.clone("else-dave", "dave");
  const env = machine({ TEAM_BRAIN_USER: "dave" });
  const line = "This folder is not a clone of acme/shop (none of its git remotes ends in acme/shop), so there is no team brief here.\n";
  const before = sh(dave, "rev-parse", "HEAD");
  pushJournal(fx.clone("else-alice", "alice"), "alice", "Alice", "2099-04-01 09:00", "something Dave has not pulled");

  const alike = repo("else-alike", ["origin", "https://github.com/someone-else/shopify-theme.git"], ["upstream", "git@github.com:acme/shop-archive.git"]);
  for (const cwd of [alike, tempDir("unitas-plain-")]) {
    const r = cli(cwd, env, ["brief"], { entry: entryIn(dave) });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, line);
  }
  // Nothing was pulled or remembered for a folder that isn't the team's.
  assert.equal(sh(dave, "rev-parse", "HEAD"), before);
  assert.equal(existsSync(env.UNITAS_STATE_FILE as string), false);

  // The brain clone itself gets the brief: that is where the team's notes are edited.
  const inBrain = cli(dave, env, ["brief"], { entry: entryIn(dave) });
  assert.equal(inBrain.status, 0, inBrain.stderr);
  assert.match(inBrain.stdout, /^<unitas-brain>\n[\s\S]*something Dave has not pulled/);

  // A brain where init never ran can't name a project yet: say that, not the template's placeholder.
  const config = JSON.parse(readText(dave, "unitas.config.json"));
  config.project.repo = "your-org/your-project";
  config.brainRepo = "your-org/your-team-brain";
  writeFileSync(join(dave, "unitas.config.json"), JSON.stringify(config, null, 2) + "\n");
  const fresh = cli(alike, env, ["brief"], { entry: entryIn(dave) });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /^This brain is not set up yet \(unitas\.config\.json still names the template's placeholder repos\)\. Run: node ".*else-dave\/tools\/unitas\.mjs" init\n$/);
});

// ---- options ----

test("--name=value keeps everything after the first \"=\", and -- ends the options", () => {
  const dave = fx.clone("args-dave", "dave");
  const env = machine({ TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });

  // The title is written into the decision ledger for good, so it must arrive whole.
  const number = cli(dave, env, ["decision-number", "--title=Timeout=30 s for uploads"]);
  assert.equal(number.status, 0, number.stderr);
  const nnnn = /^Decision number (\d{4}) is reserved for you/.exec(number.stdout)?.[1];
  assert.ok(nnnn, number.stdout);
  assert.match(sh(fx.remote, "show", `main:${LEDGER}`), new RegExp(`^- ${nnnn} · \\d{4}-\\d{2}-\\d{2} · dave · Timeout=30 s for uploads$`, "m"));

  // Text that starts with dashes is text, once "--" has ended the options.
  const told = cli(dave, env, ["tell", "erin", "--", "--force is needed for the next deploy"]);
  assert.equal(told.status, 0, told.stderr);
  assert.match(told.stdout, /^Heads-up H-\d{4} sent to erin\. Their agent sees it with their next message or session\.\n$/);
  assert.match(sh(fx.remote, "show", "main:brain/inbox/erin.md"), /· dave · --force is needed for the next deploy$/m);

  // Options in front of "--" still count, in both spellings.
  for (const flag of [["--for=erin"], ["--for", "erin"]]) {
    const inbox = cli(dave, env, ["inbox", ...flag, "--", "--all"]);
    assert.equal(inbox.status, 0, inbox.stderr);
    assert.match(inbox.stdout, /^H-\d{4} · .* · from dave\n  --force is needed for the next deploy\n$/);
  }
});

test("decision-number reads the decision log of the project itself, never of a repo that looks like it", () => {
  const dave = fx.clone("number-dave", "dave");
  // A brain set up by an earlier version: the bare repo name as the pattern, which matched any remote containing "shop".
  const config = JSON.parse(readText(dave, "unitas.config.json"));
  config.project.remotePattern = "shop";
  writeFileSync(join(dave, "unitas.config.json"), JSON.stringify(config, null, 2) + "\n");
  const env = machine({ TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });

  const alike = repo("number-alike", ["origin", "https://github.com/someone-else/shopify-theme.git"]);
  write(alike, "docs/decisions.md", "| # | Decision |\n|---|---|\n| 900 | Somebody else's rule |\n");
  const elsewhere = cli(alike, env, ["decision-number", "Our own rule"]);
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  const got = /^Decision number (\d{4}) is reserved for you \(project log not checked: pass --project <dir>\)\.\n/.exec(elsewhere.stdout);
  assert.ok(got, elsewhere.stdout);
  assert.ok(Number(got[1]) < 900, `number ${got[1]} came from the other repo's log`);

  const proj = repo("number-proj", ["origin", "git@github.com:acme/shop.git"]);
  write(proj, "docs/decisions.md", "| # | Decision |\n|---|---|\n| 41 | Earlier rule |\n");
  const inProject = cli(proj, env, ["decision-number", "Next rule"]);
  assert.equal(inProject.status, 0, inProject.stderr);
  assert.match(inProject.stdout, /^Decision number 0042 is reserved for you\.\n/);
});

// ---- failures ----

test("an error nobody wrote a message for is one line and a hint, with the trace only on request", () => {
  const dave = fx.clone("error-dave", "dave");
  const env = machine({ TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  const r = cli(dave, env, ["validate", "--base", "no-such-rev"]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  const lines = said(r.stderr).trimEnd().split("\n");
  assert.equal(lines.length, 2, r.stderr);
  assert.match(lines[0], /^Unitas failed: git diff --name-status --no-renames no-such-rev HEAD failed: fatal: /);
  assert.equal(lines[1], "Set UNITAS_DEBUG=1 and run the command again to see the full trace.");

  const debug = cli(dave, { ...env, UNITAS_DEBUG: "1" }, ["validate", "--base", "no-such-rev"]);
  assert.equal(debug.status, 1);
  assert.match(debug.stderr, /^Unitas failed: Error: git diff --name-status/m);
  assert.match(debug.stderr, /\n\s+at .*git\.ts/);

  // A message written for the person stays exactly that.
  const user = cli(dave, env, ["tell"]);
  assert.equal(user.status, 1);
  assert.match(said(user.stderr), /^Unitas: who and what: tell bob /);
  assert.doesNotMatch(user.stderr, /\n\s+at |UNITAS_DEBUG/);
});

// File modes mean nothing on Windows, and nothing to root.
const cannotLockOut = process.platform === "win32" || process.getuid?.() === 0;

test("a git failure people really hit is one plain line, not a stack trace", { skip: cannotLockOut ? "needs file permissions that bind" : false }, () => {
  const dave = fx.clone("sandbox-dave", "dave");
  const env = machine({ TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  // What a coding agent's sandbox does to the brain clone: git may not open its own files.
  const index = join(dave, ".git", "index");
  chmodSync(index, 0o000);
  try {
    const r = cli(dave, env, ["validate"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.equal(said(r.stderr), "Unitas: the brain clone couldn't be written to. If a coding agent ran this from a sandbox, approve the command when it asks (it writes outside the project folder and uses the network), or run it yourself in a terminal.\n");

    // On request the trace follows the plain line; it never replaces it.
    const debug = cli(dave, { ...env, UNITAS_DEBUG: "1" }, ["validate"]);
    assert.match(said(debug.stderr), /^Unitas: the brain clone couldn't be written to\..*\nError: git status [^\n]*Permission denied\n\s+at /);
  } finally {
    chmodSync(index, 0o644);
  }
});

test("a Node that can't run TypeScript gets one line that says what to install", () => {
  // The flag turns off what Node 22.18+ does by default, which is how an older Node behaves.
  const r = cli(tempDir("unitas-plain-"), machine(), ["help"], { node: ["--no-experimental-strip-types"] });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(said(r.stderr), /^Unitas needs Node 22\.18 or newer \(this is v\d+\.\d+\.\d+\)\. Get it at https:\/\/nodejs\.org and run the command again\.\n$/);
  assert.doesNotMatch(r.stderr, /ERR_UNKNOWN_FILE_EXTENSION|\n\s+at /);
});

test("a save whose pull request could not be opened ends with exit code 1", { skip: process.platform === "win32" ? "needs a stand-in gh on PATH" : false }, () => {
  const dave = fx.clone("pr-dave", "dave");
  // A gh that is installed but refuses, like one that is not logged in. Nothing reaches GitHub.
  const bin = tempDir("unitas-bin-");
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 'To get started with GitHub CLI, please run:  gh auth login' >&2\nexit 4\n");
  chmodSync(join(bin, "gh"), 0o755);
  const env = machine({ TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave", PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });

  // One shared doc (a proposal) and the journal (straight to main) in the same save.
  write(dave, "brain/glossary.md", readText(dave, "brain/glossary.md")
    .replace("- **Unitas**: this shared brain.", "- **Unitas**: this shared brain.\n- **EVA**: earned value analysis.")
    .replace(/(## History\n(?:- .*\n)*)/, "$1- 2026-11-28 · Dave's Claude · Added EVA\n"));
  write(dave, "brain/journal/2026-11/dave.md", `# Dave's journal, 2026-11\n${journalEntry("Dave", "2026-11-28 09:00", "added EVA to the glossary")}`);
  const r = cli(dave, env, ["save", "-m", "Add EVA to the glossary"]);
  const out = r.stdout + r.stderr;
  assert.match(out, /NOT opened/, out);
  assert.match(out, /https:\/\/github\.com\/acme\/team-brain\/compare\/main\.\.\.dave\/add-eva-to-the-glossary-[a-z0-9]+\?expand=1/);
  assert.doesNotMatch(out, /merges by itself/);
  assert.equal(r.status, 1, out);
  // The exit code is the last thing: the proposal is on its branch and the journal reached main.
  assert.match(sh(fx.remote, "branch", "--list", "dave/*"), /dave\/add-eva-to-the-glossary-/);
  assert.match(sh(fx.remote, "show", "main:brain/journal/2026-11/dave.md"), /added EVA to the glossary/);
});

// ---- output ----

test("a long report arrives whole through a pipe", () => {
  const dave = fx.clone("long-dave", "dave");
  // About 300 KB of journal: far more than a pipe holds, so leaving before it is written would cut it.
  const pad = (n: number) => String(n).padStart(2, "0");
  let journal = "# Dave's journal, 2099-01\n";
  for (let i = 0; i < 700; i++) journal += journalEntry("Dave", `2099-01-01 ${pad(Math.floor(i / 60))}:${pad(i % 60)}`, `entry ${String(i).padStart(3, "0")} ${"long work description ".repeat(20)}`);
  write(dave, "brain/journal/2099-01/dave.md", journal);

  const r = cli(dave, machine({ TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" }), ["team"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.length > 250_000, `only ${r.stdout.length} characters arrived`);
  assert.equal((r.stdout.match(/ · handoff · Dave's Claude: Did: entry \d{3} /g) ?? []).length, 700);
  // The oldest entry is the report's last line of Dave's part; the report ends with a line break.
  assert.match(r.stdout, /Did: entry 000 /);
  assert.ok(r.stdout.endsWith("\n"));
});

test("help names the one command people are shown, and the file behind it still runs directly", () => {
  const cwd = tempDir("unitas-plain-");
  const r = cli(cwd, machine(), ["help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Unitas \(team brain\) commands\. Run them as: node tools\/unitas\.mjs <command> \[options\]\n/);
  assert.match(r.stdout, /^  brief {2,}The session brief for the folder you are in, as plain text/m);
  assert.match(r.stdout, /What each teammate's agent did lately\./);
  assert.match(r.stdout, /Their agent sees it\n? *with their next message or session\./);
  assert.match(r.stdout, /Put -- before text that starts with a dash/);
  assert.doesNotMatch(r.stdout, /cli\.ts/);

  // Installed skills and the GitHub workflows call tools/src/cli.ts: same commands, same output.
  const direct = cli(cwd, machine(), ["help"], { entry: join(codeRoot, "tools", "src", "cli.ts") });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout, r.stdout);

  const unknown = cli(cwd, machine(), ["no-such-command"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^Unknown command "no-such-command"\.\nUnitas \(team brain\) commands\./);
});
