import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { save } from "../src/save.ts";
import { fixture, sh, write, readText, journalEntry, type Fixture } from "./helpers.ts";

let fx: Fixture;
before(() => { fx = fixture(); });
after(() => fx.cleanup());

const quiet = () => {};
const J = "brain/journal/2026-11";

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
  await assert.rejects(save({ dir: a, user: "carol", message: "x", log: quiet, noPr: true }), /dave's personal file/);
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
  sh(a, "remote", "set-url", "origin", join(fx.root, "does-not-exist.git"));
  write(a, `${J}/bob.md`, `# Bob's journal, 2026-11\n${journalEntry("Bob", "2026-11-27 18:00", "offline work")}`);
  const r = await save({ dir: a, user: "bob", message: "offline", log: quiet, noPr: true });
  assert.ok(r.committed && !r.pushed);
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
