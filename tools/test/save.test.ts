import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, appendFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { save, mergeJournal } from "../src/save.ts";
import { refreshProposals } from "../src/refresh.ts";
import { validateFile } from "../src/validate.ts";
import { loadConfig } from "../src/config.ts";
import { fixture, sh, write, readText, journalEntry, type Fixture } from "./helpers.ts";

let fx: Fixture;
before(() => { fx = fixture(); });
after(() => fx.cleanup());

const quiet = () => {};
const J = "brain/journal/2026-11";

/** An address nothing listens on: git answers at once with its real "no connection" words, and no network is used. */
const OFFLINE = "https://127.0.0.1:1/acme/team-brain.git";

/** Runs the `git -C "<dir>" ...` lines of a message, the way a person or agent would follow them. */
function follow(message: string, only: (args: string[]) => boolean = () => true): string[][] {
  const ran: string[][] = [];
  for (const m of message.matchAll(/git -C "([^"]+)" ([^\n,;()]+)/g)) {
    const args = m[2].trim().split(/\s+/);
    if (!only(args)) continue;
    sh(m[1], ...args);
    ran.push(args);
  }
  return ran;
}

test("two agents saving at the same moment lose nothing (5 rounds)", async () => {
  const a = fx.clone("conc-dave", "dave");
  const b = fx.clone("conc-erin", "erin");
  for (let round = 1; round <= 5; round++) {
    const stamp = `2026-11-2${round} 10:0${round}`;
    if (round === 1) {
      write(a, `${J}/dave.md`, "# Dave's journal, 2026-11\n");
      write(b, `${J}/erin.md`, "# Erin's journal, 2026-11\n");
    }
    appendFileSync(join(a, `${J}/dave.md`), journalEntry("Dave", stamp, `dave round ${round}`));
    appendFileSync(join(b, `${J}/erin.md`), journalEntry("Erin", stamp, `erin round ${round}`));
    const [ra, rb] = await Promise.all([
      save({ dir: a, user: "dave", message: `round ${round}`, log: quiet, noPr: true }),
      save({ dir: b, user: "erin", message: `round ${round}`, log: quiet, noPr: true }),
    ]);
    assert.ok(ra.pushed && rb.pushed, `round ${round}: both pushed`);
  }
  const check = fx.clone("conc-check", "alice");
  const log = sh(check, "log", "--format=%s", "origin/main");
  for (let round = 1; round <= 5; round++) {
    assert.match(log, new RegExp(`dave: round ${round}\\b`));
    assert.match(log, new RegExp(`erin: round ${round}\\b`));
    assert.match(readText(check, `${J}/dave.md`), new RegExp(`dave round ${round}\\b`));
    assert.match(readText(check, `${J}/erin.md`), new RegExp(`erin round ${round}\\b`));
  }
  assert.match(sh(check, "log", "-1", "--format=%B", "--grep=^dave:"), /Brain-Agent: dave/);
});

test("a secret stops the save and nothing is committed", async () => {
  const a = fx.clone("secret-carol", "carol");
  const before = sh(a, "rev-parse", "HEAD");
  write(a, `${J}/carol.md`, `# Carol's journal, 2026-11\n\n### 2026-11-27 12:00 · Carol's Claude · note\n- token ${"gh" + "p_"}${"Z9".repeat(20)}\n`);
  await assert.rejects(save({ dir: a, user: "carol", message: "oops", log: quiet, noPr: true }), /GitHub token[\s\S]*nothing was saved|nothing was saved[\s\S]*GitHub token/);
  assert.equal(sh(a, "rev-parse", "HEAD"), before);
});

test("writing another person's page is refused", async () => {
  const a = fx.clone("other-carol", "carol");
  appendFileSync(join(a, "brain/people/dave.md"), "\n- sneaky\n");
  // The sentence is about whoever writes for Dave, whichever coding agent that is.
  await assert.rejects(save({ dir: a, user: "carol", message: "x", log: quiet, noPr: true }), /dave's personal file\. Only dave's agent writes there/);
});

test("hand edits of STATUS.md and files outside brain/ are refused", async () => {
  const a = fx.clone("status-carol", "carol");
  appendFileSync(join(a, "brain/STATUS.md"), "\nhand edit\n");
  write(a, "notes.txt", "x");
  await assert.rejects(save({ dir: a, user: "carol", message: "x", log: quiet, noPr: true }), (e: Error) => /generated file/.test(e.message) && /outside brain\//.test(e.message));
});

test("a shared-doc change becomes a branch, and local main goes back to main", async () => {
  const a = fx.clone("shared-dave", "dave");
  const glossary = readText(a, "brain/glossary.md");
  const changed = glossary
    .replace("- **Unitas**: this shared brain.", "- **Unitas**: this shared brain.\n- **EVA**: earned value analysis.")
    .replace(/(## History\n(?:- .*\n)*)/, "$1- 2026-11-28 · Dave's Claude · Added EVA\n");
  write(a, "brain/glossary.md", changed);
  write(a, `${J}/dave.md`, readText(a, `${J}/dave.md`) + journalEntry("Dave", "2026-11-28 09:00", "glossary"));
  const r = await save({ dir: a, user: "dave", message: "Add EVA to the glossary", log: quiet, noPr: true });
  assert.ok(r.branch?.startsWith("dave/add-eva-to-the-glossary"));
  assert.ok(r.pushed, "personal part pushed to main");
  assert.equal(readText(a, "brain/glossary.md"), glossary, "local glossary back to main's version");
  assert.equal(sh(a, "status", "--porcelain").trim(), "");
  const onBranch = sh(a, "show", `origin/${r.branch}:brain/glossary.md`);
  assert.match(onBranch, /EVA/);
  assert.doesNotMatch(sh(a, "show", "origin/main:brain/glossary.md"), /EVA/);
  assert.match(sh(a, "log", "-1", "--format=%B", `origin/${r.branch}`), /Brain-Agent: dave/);
});

test("a change without a History line is refused", async () => {
  const a = fx.clone("nohist-dave", "dave");
  appendFileSync(join(a, "brain/CORE.md"), "\n- one more fact\n");
  await assert.rejects(save({ dir: a, user: "dave", message: "x", log: quiet, noPr: true }), /History line/);
});

test("offline: the commit stays local and the next save pushes it", async () => {
  const a = fx.clone("offline-bob", "bob");
  sh(a, "remote", "set-url", "origin", OFFLINE);
  write(a, `${J}/bob.md`, `# Bob's journal, 2026-11\n${journalEntry("Bob", "2026-11-27 18:00", "offline work")}`);
  const said: string[] = [];
  const r = await save({ dir: a, user: "bob", message: "offline", log: (s) => said.push(s), noPr: true });
  assert.ok(r.committed && !r.pushed);
  // Only the next save pushes it: the session start pulls, it never pushes.
  assert.match(said.join("\n"), /Saved on this machine, but not pushed \(offline\?\)\. The next save pushes it\./);
  assert.doesNotMatch(said.join("\n"), /session start/);
  sh(a, "remote", "set-url", "origin", fx.remote);
  const r2 = await save({ dir: a, user: "bob", message: "later", log: quiet, noPr: true });
  assert.ok(r2.pushed);
  const check = fx.clone("offline-check", "alice");
  assert.ok(existsSync(join(check, `${J}/bob.md`)));
});

test("updating an open proposal works, also with a deleted file, and leaves no local branch", async () => {
  const a = fx.clone("amend-carol", "carol");
  const glossary = readText(a, "brain/glossary.md");
  const v1 = glossary.replace(/(## History\n(?:- .*\n)*)/, "$1- 2026-11-29 · Carol's Claude · First change\n").replace("- **Unitas**: this shared brain.", "- **Unitas**: this shared brain.\n- **WIP**: work in progress.");
  write(a, "brain/glossary.md", v1);
  const r = await save({ dir: a, user: "carol", message: "Glossary WIP", log: quiet, noPr: true });
  assert.ok(r.branch);
  assert.equal(sh(a, "branch", "--list", r.branch!).trim(), "", "no local proposal branch left");

  // Second round on the same proposal: edit the full file again and delete a tracked file.
  const v2 = v1.replace("work in progress.", "work in progress (unfinished).").replace(/(## History\n(?:- .*\n)*)/, "$1- 2026-11-29 · Carol's Claude · Second change\n");
  write(a, "brain/glossary.md", v2);
  sh(a, "rm", "--quiet", "brain/topics/.gitkeep");
  await save({ dir: a, user: "carol", message: "Glossary WIP, round 2", branch: r.branch, log: quiet, noPr: true });
  assert.match(sh(a, "show", `origin/${r.branch}:brain/glossary.md`), /work in progress \(unfinished\)/);
  assert.match(sh(a, "ls-tree", "-r", "--name-only", `origin/${r.branch}`), /^(?![\s\S]*brain\/topics\/\.gitkeep)/);
  assert.equal(sh(a, "status", "--porcelain").trim(), "");
  assert.equal(sh(a, "branch", "--list", r.branch!).trim(), "");
});

test("staged new shared files also leave the index after proposing", async () => {
  const a = fx.clone("staged-new", "dave");
  write(a, "brain/topics/kpis.md", `---
id: topic-kpis
title: KPIs
owners: [dave]
covers: []
last_verified_commit: ""
last_verified_at: 2026-11-29
confidence: unverified
updated_by: "Dave's Claude"
---
# KPIs
- K1 to K3.

## History
- 2026-11-29 · Dave's Claude · New
`);
  sh(a, "add", "brain/topics/kpis.md");
  const r = await save({ dir: a, user: "dave", message: "KPI topic", log: quiet, noPr: true });
  assert.match(sh(a, "show", `origin/${r.branch}:brain/topics/kpis.md`), /K1 to K3/);
  assert.equal(sh(a, "status", "--porcelain").trim(), "");
});

test("library files are proposed as they are, and leave the local tree", async () => {
  const a = fx.clone("library-alice", "alice");
  const H = "\n## History\n- 2026-12-03 · Alice's Claude · Added\n";
  const card = (file: string) => `---\nid: lib-${file.replace(/[^a-z0-9]+/g, "-")}\ntitle: X\nfile: ${file}\ntype: data\ndate: "2026-10-30"\nsource: The client\nsensitivity: confidential\ncleaned: dropped order-id\nadded_by: "Alice's Claude"\n---\n# X\n${H}`;
  write(a, "brain/library/INDEX.md", `# Library\n${H}`);
  write(a, "brain/library/data/returns.cleaned.csv", "sku,reason\nSKU1000001,APPAREL_TOO_LARGE\n");
  write(a, "brain/library/data/returns.cleaned.csv.card.md", card("returns.cleaned.csv"));
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe, 0x00, 0x01]);
  mkdirSync(join(a, "brain/library/screenshots"), { recursive: true });
  writeFileSync(join(a, "brain/library/screenshots/ci.png"), png);
  write(a, "brain/library/screenshots/ci.png.card.md", card("ci.png"));
  const r = await save({ dir: a, user: "alice", message: "Library: first files", log: quiet, noPr: true });
  assert.ok(r.branch?.startsWith("alice/library-first-files"));
  assert.match(sh(a, "show", `origin/${r.branch}:brain/library/data/returns.cleaned.csv`), /APPAREL_TOO_LARGE/);
  assert.equal(sh(a, "cat-file", "-s", `origin/${r.branch}:brain/library/screenshots/ci.png`).trim(), String(png.length));
  assert.ok(!existsSync(join(a, "brain/library/data/returns.cleaned.csv")), "local tree back to main");
  assert.equal(sh(a, "status", "--porcelain").trim(), "");
});

test("a library file without a card is refused", async () => {
  const a = fx.clone("library-nocard", "alice");
  write(a, "brain/library/data/orphan.csv", "asin\nSKU1000001\n");
  await assert.rejects(save({ dir: a, user: "alice", message: "x", log: quiet, noPr: true }), /without a card/);
});

// ---- what the save says when something is in the way ----

const TOPIC = (id: string, owner: string, line: string, history: string) => `---
id: topic-${id}
title: "${id}"
owners: [${owner}]
covers: []
last_verified_commit: ""
last_verified_at: 2026-11-29
confidence: unverified
updated_by: "Alice's Claude"
---
# ${id}

## Gotchas
${line}

## History
- 2026-11-29 · Alice's Claude · Started
${history}`;

/** Puts a file on main directly, standing in for a proposal that was reviewed and merged. */
function merged(dir: string, rel: string, content: string, who: string): void {
  write(dir, rel, content);
  sh(dir, "add", "--", rel);
  sh(dir, "commit", "--quiet", "-m", `${who}: ${rel}`, "-m", `Brain-Agent: ${who}`);
  sh(dir, "push", "--quiet", "origin", "main");
}

test("without a git name and e-mail the save says which two lines to run, and stages nothing", async () => {
  const a = fx.clone("noname-carol", "carol");
  sh(a, "config", "user.email", ""); // what a fresh machine looks like to git, whatever the tester's own settings are
  write(a, `${J}/carol.md`, `# Carol's journal, 2026-11\n${journalEntry("Carol", "2026-11-29 09:00", "first save on a new machine")}`);
  const before = sh(a, "rev-parse", "HEAD");
  await assert.rejects(
    save({ dir: a, user: "carol", message: "first save", log: quiet, noPr: true }),
    (e: Error) =>
      e.constructor.name === "UserError" &&
      /git doesn't know who you are yet/.test(e.message) &&
      /git config --global user\.name "Your Name"/.test(e.message) &&
      /git config --global user\.email "you@example\.com"/.test(e.message),
  );
  assert.equal(sh(a, "rev-parse", "HEAD"), before);
  assert.equal(sh(a, "status", "--porcelain", "--untracked-files=all").trim(), `?? ${J}/carol.md`, "nothing was staged");
  // A dry run commits nothing, so it doesn't need to know who you are.
  const dry = await save({ dir: a, user: "carol", message: "first save", dryRun: true, log: quiet, noPr: true });
  assert.deepEqual(dry.personal, [`${J}/carol.md`]);
});

test("an edit made on an older main: the save says how to redo it, and the steps work with the file still changed", async () => {
  merged(fx.clone("stale-seed", "alice"), "brain/topics/returns.md", TOPIC("returns", "alice", "- Returns close after 30 days.", ""), "alice");
  const stale = fx.clone("stale-dave", "dave");
  // A teammate's change to the same line is merged while Dave's clone stays as it was.
  merged(fx.clone("stale-erin", "erin"), "brain/topics/returns.md", TOPIC("returns", "alice", "- Returns close after 14 days.", "- 2026-11-29 · Erin's Claude · 14 days\n"), "erin");

  const mine = TOPIC("returns", "alice", "- Returns close after 30 days, 60 for members.", "- 2026-11-29 · Dave's Claude · Members\n");
  write(stale, "brain/topics/returns.md", mine);
  // Dave has more in flight: a shared edit that fits main as it is, and his journal.
  const questions = readText(stale, "brain/open-questions.md").trimEnd() + "\n- 2026-11-29 · Dave's Claude · Asked about members\n";
  write(stale, "brain/open-questions.md", questions.replace("\n## History", "\n### Q-0002 · Do members get 60 days everywhere?\n- Status: open\n\n## History"));
  appendFileSync(join(stale, `${J}/dave.md`), journalEntry("Dave", "2026-11-29 10:00", "returns wording"));

  const err: Error = await save({ dir: stale, user: "dave", message: "Returns for members", log: quiet, noPr: true }).then(() => assert.fail("the save should stop"), (e) => e);
  assert.equal(err.constructor.name, "UserError");
  assert.match(err.message, /^your change to brain\/topics\/returns\.md conflicts with what is on main now/);
  assert.doesNotMatch(err.message, /open-questions/, "only the file that really conflicts is named");
  assert.doesNotMatch(err.message, /pull --ff-only/, "that command refuses to run while the edited file is changed");
  // Nothing was proposed and nothing is lost or left lying around.
  assert.equal(readText(stale, "brain/topics/returns.md"), mine);
  assert.equal(sh(stale, "branch", "--list", "dave/*").trim(), "", "no local proposal branch");
  assert.equal(sh(stale, "worktree", "list").trim().split("\n").length, 1);

  // Follow the steps as printed: move the file out of the clone, then run the git lines.
  assert.match(err.message, /1\. Move brain\/topics\/returns\.md out of the brain clone/);
  const outside = mkdtempSync(join(tmpdir(), "unitas-kept-"));
  const kept = join(outside, "returns.md");
  renameSync(join(stale, "brain/topics/returns.md"), kept);
  const ran = follow(err.message);
  assert.deepEqual(ran.map((args) => args[0]), ["checkout", "pull"]);
  assert.match(readText(stale, "brain/topics/returns.md"), /14 days/, "the clone is on today's main");
  assert.match(readText(stale, "brain/open-questions.md"), /Q-0002/, "the other edit is still there");
  assert.match(readText(stale, `${J}/dave.md`), /returns wording/, "and so is the journal entry");

  // The change made again on top of the teammate's version goes through.
  write(stale, "brain/topics/returns.md", TOPIC("returns", "alice", "- Returns close after 14 days, 60 for members.", "- 2026-11-29 · Erin's Claude · 14 days\n- 2026-11-29 · Dave's Claude · Members\n"));
  const r = await save({ dir: stale, user: "dave", message: "Returns for members", log: quiet, noPr: true });
  assert.ok(r.branch && r.pushed);
  assert.match(sh(stale, "show", `origin/${r.branch}:brain/topics/returns.md`), /14 days, 60 for members/);
  assert.match(sh(stale, "show", `origin/${r.branch}:brain/open-questions.md`), /Q-0002/);
  assert.equal(sh(stale, "status", "--porcelain").trim(), "");
  rmSync(outside, { recursive: true, force: true });
});

test("an unreserved decision number: the hint names the command people are shown, tools/unitas.mjs", async () => {
  const a = fx.clone("hint-dave", "dave");
  write(a, "brain/decisions/0907-sample.md", `---
id: decision-0907
title: "Sample"
owners: [dave]
covers: []
last_verified_commit: ""
last_verified_at: 2026-12-03
confidence: unverified
updated_by: "Dave's Claude"
status: active
---
# 0907 · Sample

## History
- 2026-12-03 · Dave's Claude · Recorded
`);
  await assert.rejects(save({ dir: a, user: "dave", message: "sample decision", log: quiet, noPr: true }), (e: Error) => {
    assert.match(e.message, /weren't reserved/);
    assert.ok(e.message.includes(`Reserve one with: node "${a.replace(/\\/g, "/")}/tools/unitas.mjs" decision-number "<title>"`), e.message);
    assert.doesNotMatch(e.message, /cli\.ts/);
    return true;
  });
});

test("a clone left in the middle of a rebase: the save names the commands, not 'ask a person'", async () => {
  const a = fx.clone("midrebase-carol", "carol");
  mkdirSync(join(a, ".git", "rebase-merge"));
  await assert.rejects(save({ dir: a, user: "carol", message: "x", log: quiet, noPr: true }), (e: Error) => {
    assert.match(e.message, /in the middle of a rebase or merge/);
    assert.ok(e.message.includes(`git -C "${a}" status`) && e.message.includes(`git -C "${a}" rebase --abort`), e.message);
    assert.doesNotMatch(e.message, /ask a person/i);
    return true;
  });
});

test("a proposal that really conflicts with main: refresh says how to move on", async () => {
  merged(fx.clone("stuck-seed", "alice"), "brain/topics/shipping.md", TOPIC("shipping", "alice", "- Ships from Vienna.", ""), "alice");
  const carol = fx.clone("stuck-carol", "carol");
  sh(carol, "switch", "--quiet", "-c", "carol/shipping");
  write(carol, "brain/topics/shipping.md", TOPIC("shipping", "alice", "- Ships from Graz.", "- 2026-11-30 · Carol's Claude · Graz\n"));
  sh(carol, "commit", "--quiet", "-am", "carol: graz", "-m", "Brain-Agent: carol");
  sh(carol, "push", "--quiet", "-u", "origin", "carol/shipping");
  merged(fx.clone("stuck-dave", "dave"), "brain/topics/shipping.md", TOPIC("shipping", "alice", "- Ships from Linz.", "- 2026-11-30 · Dave's Claude · Linz\n"), "dave");

  const lines = await refreshProposals({ dir: fx.clone("stuck-check", "carol"), user: "carol", branches: ["carol/shipping"], log: quiet });
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    "carol/shipping: needs a person (conflicts outside History lines): brain/topics/shipping.md. To move on: make the edit again on the current main, save it as a new proposal, and close the old pull request (branch carol/shipping).",
  );
});

// ---- two things at once in one clone ----

test("a save waits out another git command's lock on the clone instead of failing on it", async () => {
  const a = fx.clone("lock-erin", "erin");
  appendFileSync(join(a, `${J}/erin.md`), journalEntry("Erin", "2026-11-29 11:00", "saved while a pull held the lock"));
  const lock = join(a, ".git", "index.lock");
  writeFileSync(lock, "");
  const release = setTimeout(() => rmSync(lock, { force: true }), 300);
  try {
    const r = await save({ dir: a, user: "erin", message: "lock", log: quiet, noPr: true });
    assert.ok(r.committed && r.pushed);
  } finally {
    clearTimeout(release);
    rmSync(lock, { force: true });
  }
  assert.match(sh(a, "show", `origin/main:${J}/erin.md`), /saved while a pull held the lock/);
});

test("a lock that a crashed command left behind: one plain sentence that names the file, nothing committed", async () => {
  const a = fx.clone("stuck-lock-erin", "erin");
  appendFileSync(join(a, `${J}/erin.md`), journalEntry("Erin", "2026-11-29 12:00", "behind a stale lock"));
  const before = sh(a, "rev-parse", "HEAD");
  const lock = join(a, ".git", "index.lock");
  writeFileSync(lock, "");
  try {
    await assert.rejects(save({ dir: a, user: "erin", message: "stuck", log: quiet, noPr: true }), (e: Error) => {
      assert.equal(e.constructor.name, "UserError");
      assert.match(e.message, /^another git or Unitas command is using the brain clone right now\./);
      assert.match(e.message, /index\.lock/);
      return true;
    });
  } finally {
    rmSync(lock, { force: true });
  }
  assert.equal(sh(a, "rev-parse", "HEAD"), before);
  // With the lock gone the same save goes through.
  assert.ok((await save({ dir: a, user: "erin", message: "stuck", log: quiet, noPr: true })).pushed);
});

test("the same save started twice at once in one clone: neither fails, the entry is on main once", async () => {
  const a = fx.clone("double-bob", "bob");
  appendFileSync(join(a, `${J}/bob.md`), journalEntry("Bob", "2026-11-29 13:00", "saved twice at once"));
  await Promise.all([
    save({ dir: a, user: "bob", message: "double save", log: quiet, noPr: true }),
    save({ dir: a, user: "bob", message: "double save", log: quiet, noPr: true }),
  ]);
  // Whichever of the two lost the race left the pushing to the other, or to this third one.
  await save({ dir: a, user: "bob", message: "double save", log: quiet, noPr: true });
  const check = fx.clone("double-check", "alice");
  assert.equal(readText(check, `${J}/bob.md`).split("saved twice at once").length - 1, 1);
  assert.equal(sh(check, "log", "--format=%s", "origin/main").split("\n").filter((l) => l === "bob: double save").length, 1);
  assert.equal(sh(a, "status", "--porcelain").trim(), "");
});

// ---- one person's journal from two machines (the merge itself; the whole save is in push.test.ts) ----

test("mergeJournal: main's version first, then this machine's entries that main lacks", () => {
  const title = "# Carol's journal, 2026-12\n";
  const base = title + journalEntry("Carol", "2026-12-01 09:00", "before either machine");
  const laptop = base + journalEntry("Carol", "2026-12-02 10:00", "laptop work");
  const desktop = base + journalEntry("Carol", "2026-12-02 09:30", "desktop work") + journalEntry("Carol", "2026-12-02 11:00", "more desktop work");
  const caps = loadConfig(fx.clone("merge-config", "carol")).caps;
  const path = "brain/journal/2026-12/carol.md";

  const both = mergeJournal(laptop, desktop);
  assert.equal(both, laptop + journalEntry("Carol", "2026-12-02 09:30", "desktop work") + journalEntry("Carol", "2026-12-02 11:00", "more desktop work"));
  assert.deepEqual(validateFile(path, both!, { caps, old: laptop }), [], "append-only against what is on main");
  assert.equal(both!.split("before either machine").length - 1, 1, "what both had is there once");

  // Both machines started the month's file: one title, both entries.
  const fresh = mergeJournal(title + journalEntry("Carol", "2026-12-02 10:00", "laptop work"), title + journalEntry("Carol", "2026-12-02 09:30", "desktop work"));
  assert.equal(fresh, title + journalEntry("Carol", "2026-12-02 10:00", "laptop work") + journalEntry("Carol", "2026-12-02 09:30", "desktop work"));
  // A differently worded title on this machine is not content: main's stays.
  assert.equal(mergeJournal(laptop, desktop.replace(title, "# Journal of Carol\n"))!.split("\n")[0], title.trim());

  // Nothing new here: main's text comes back untouched. Windows line endings don't make an entry "new".
  assert.equal(mergeJournal(laptop, base), laptop);
  assert.equal(mergeJournal(laptop, laptop.replace(/\n/g, "\r\n")), laptop);

  // Text above the first entry that main doesn't have has no right place: a person decides.
  assert.equal(mergeJournal(laptop, title + "Remember to ask about the Q3 numbers.\n" + journalEntry("Carol", "2026-12-02 09:30", "desktop work")), null);
});
