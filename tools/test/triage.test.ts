// Triage: which brain proposals merge by themselves and which need a person.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fixture, sh, write, readText, type Fixture } from "./helpers.ts";
import { triage, onlyAdds, sameOwnersAndCovers, coversEverything } from "../src/triage.ts";
import { validateFile } from "../src/validate.ts";
import { loadConfig } from "../src/config.ts";
import { save } from "../src/save.ts";

let fx: Fixture; // a team of five
let solo: Fixture; // a brain whose main has one people page: Alice's
let seedTopic: string;
let listTopic: string;
before(() => {
  fx = fixture();
  // A topic owned by Alice and a decision owned by Erin on main.
  const alice = fx.clone("seed-triage", "alice");
  write(alice, "brain/topics/rules.md", topic("alice", "- `the best` is banned."));
  write(alice, "brain/decisions/0045-remove-products.md", decision("erin"));
  // The same kind of topic with its owners and covers written as block lists, one item per line.
  write(alice, "brain/topics/lists.md", topic("alice", "- Lists.").replace("topic-rules", "topic-lists").replace("owners: [alice]", "owners:\n  - alice").replace("covers: []", 'covers:\n  - "backend/**"'));
  sh(alice, "add", "-A");
  sh(alice, "commit", "--quiet", "-m", "seed", "-m", "Brain-Agent: alice");
  sh(alice, "push", "--quiet", "origin", "main");
  seedTopic = readText(alice, "brain/topics/rules.md");
  listTopic = readText(alice, "brain/topics/lists.md");

  solo = oneMember();
});
after(() => {
  fx.cleanup();
  solo.cleanup();
});
const quiet = () => {};

/** A brain as it is right after its creator set it up: one people page (with her GitHub login) and her first topic. */
function oneMember(): Fixture {
  const f = fixture();
  const only = f.clone("seed-solo", "alice");
  for (const id of ["bob", "carol", "dave", "erin"]) sh(only, "rm", "--quiet", `brain/people/${id}.md`);
  write(only, "brain/people/alice.md", person("alice", "Alice", "alice-gh"));
  write(only, "brain/topics/rules.md", topic("alice", "- `the best` is banned."));
  sh(only, "add", "-A");
  sh(only, "commit", "--quiet", "-m", "one member", "-m", "Brain-Agent: alice");
  sh(only, "push", "--quiet", "origin", "main");
  return f;
}

function person(id: string, name: string, github: string): string {
  return `---\nid: ${id}\nname: ${name}\ngithub: ${github}\narea: "sample area"\nfocus: ""\nclaims: []\nblockers: []\nupdated: 2026-11-27\n---\n# ${name}\n\n## Current focus\n\n## Recent\n\n## Open threads\n\n## Questions\n`;
}

function topic(owner: string, gotcha: string, extraHistory = ""): string {
  return `---
id: topic-rules
title: "Rules"
owners: [${owner}]
covers: []
last_verified_commit: ""
last_verified_at: 2026-12-04
confidence: unverified
updated_by: "Alice's Claude"
---
# Rules

## Gotchas
${gotcha}

## History
- 2026-12-04 · Alice's Claude · Started
${extraHistory}`;
}

function decision(owner: string, extra = ""): string {
  return `---
id: decision-0045
title: "Remove products"
owners: [${owner}]
covers: []
last_verified_commit: ""
last_verified_at: 2026-12-04
confidence: unverified
updated_by: "Erin's Claude"
status: active
---
# 0045 · Remove products

## Decision
Admins archive or delete.${extra}

## History
- 2026-12-04 · Erin's Claude · Proposed
`;
}

/** A proposal branch with one signed commit; returns [clone, base, head]. */
function propose(name: string, user: string, files: Record<string, string>, agent = user, from: Fixture = fx): [string, string, string] {
  const dir = from.clone(name, user);
  sh(dir, "switch", "--quiet", "-c", `${user}/${name}`);
  commit(dir, `${user}: ${name}`, files, agent);
  return [dir, "origin/main", "HEAD"];
}

/** One more signed commit on the branch a clone is on. */
function commit(dir: string, subject: string, files: Record<string, string>, agent: string): void {
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "--quiet", "-m", subject, "-m", `Brain-Agent: ${agent}`);
}

/** Main moves on while a proposal is open: a teammate pushes `files` straight to it. */
function pushToMain(from: Fixture, name: string, user: string, files: Record<string, string>): void {
  const dir = from.clone(name, user);
  commit(dir, `${user}: ${name}`, files, user);
  sh(dir, "push", "--quiet", "origin", "main");
}

const signed = (text: string, who: string, what: string) => `${text.trimEnd()}\n- 2026-12-05 · ${who} · ${what}\n`;

test("onlyAdds: kept lines in order count as adding, updated_by aside; rewording doesn't", () => {
  assert.ok(onlyAdds("a\nb\nc\n", "a\nx\nb\nc\ny\n"));
  assert.ok(onlyAdds("updated_by: \"Alice's Claude\"\na\n", "updated_by: \"Erin's Claude\"\na\nb\n"));
  assert.ok(!onlyAdds("a\nb\n", "a\nB\n"));
  assert.ok(!onlyAdds("a\nb\n", "b\na\n"));
});

test("routine: own topic, adding to someone else's topic, new questions and answers", async () => {
  let [dir, b, h] = propose("own-topic", "alice", { "brain/topics/rules.md": topic("alice", "- `the best` is no longer banned.", "- 2026-12-04 · Alice's Claude · Reworded\n") });
  let t = await triage(dir, b, h, "alice");
  assert.ok(t.auto, t.reasons.join("; "));
  assert.match(t.reasons.join(), /proposer owns this topic/);

  [dir, b, h] = propose("add-gotcha", "erin", { "brain/topics/rules.md": seedTopic.replace("- `the best` is banned.", "- `the best` is banned.\n- `the ultimate` slips through.").trimEnd() + "\n- 2026-12-04 · Erin's Claude · Gotcha\n" });
  t = await triage(dir, b, h, "erin");
  assert.ok(t.auto, t.reasons.join("; "));
  assert.match(t.reasons.join(), /only adds to the topic/);

  const q = readText(dir, "brain/open-questions.md");
  [dir, b, h] = propose("answer", "dave", { "brain/open-questions.md": q.replace("- Status: open", "- Status: answered 2026-12-04 (Dave)").trimEnd() + "\n- 2026-12-04 · Dave's Claude · Answered Q-0001\n" });
  t = await triage(dir, b, h, "dave");
  assert.ok(t.auto, t.reasons.join("; "));
});

test("needs a person: rewording someone else's topic, a new decision, CORE, someone else's decision", async () => {
  let [dir, b, h] = propose("reword", "erin", { "brain/topics/rules.md": topic("alice", "- `the best` is allowed now.", "- 2026-12-04 · Erin's Claude · Reworded\n") });
  let t = await triage(dir, b, h, "erin");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /rewords or removes text in someone else's topic/);

  [dir, b, h] = propose("new-decision", "dave", { "brain/decisions/0046-something.md": decision("dave").replace(/0045/g, "0046") });
  t = await triage(dir, b, h, "dave");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /is a new decision/);

  const core = readText(dir, "brain/CORE.md");
  [dir, b, h] = propose("core", "alice", { "brain/CORE.md": core.replace("people approve them.", "people approve them, always.").trimEnd() + "\n- 2026-12-04 · Alice's Claude · Wording\n" });
  t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /`CORE\.md` holds the rules and facts every agent reads first/);

  [dir, b, h] = propose("other-decision", "alice", { "brain/decisions/0045-remove-products.md": decision("erin", " Only admins.") });
  t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /someone else's decision/);
  [dir, b, h] = propose("own-decision", "erin", { "brain/decisions/0045-remove-products.md": decision("erin", " Only admins.") });
  assert.ok((await triage(dir, b, h, "erin")).auto);
});

test("needs a person: deleting a question, commits by someone else, big changes, no known proposer", async () => {
  const q = readText(fx.clone("q-read", "dave"), "brain/open-questions.md");
  let [dir, b, h] = propose("delete-q", "dave", { "brain/open-questions.md": q.replace(/### Q-0001[\s\S]*?- Status: open\n/, "").trimEnd() + "\n- 2026-12-04 · Dave's Claude · Tidy\n" });
  let t = await triage(dir, b, h, "dave");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /removes Q-0001/);

  [dir, b, h] = propose("foreign-commit", "erin", { "brain/topics/new-area.md": topic("erin", "- fine").replace("topic-rules", "topic-new-area") }, "carol");
  t = await triage(dir, b, h, "erin");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /commits by someone else \(carol\)/);

  const lots = Array.from({ length: 220 }, (_, i) => `- gotcha ${i}`).join("\n");
  [dir, b, h] = propose("big", "alice", { "brain/topics/rules.md": topic("alice", lots, "- 2026-12-04 · Alice's Claude · Many\n") });
  t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.match(t.reasons.join(), /big change/);

  assert.equal((await triage(dir, b, h, null)).auto, false);
});

test("save says right away whether the proposal merges by itself", async () => {
  const a = fx.clone("save-triage", "erin");
  const lines: string[] = [];
  write(a, "brain/topics/rules.md", seedTopic.replace("- `the best` is banned.", "- `the best` is banned.\n- `showstopper` slips through.").trimEnd() + "\n- 2026-12-04 · Erin's Claude · Gotcha\n");
  const r = await save({ dir: a, user: "erin", message: "gotcha", log: (s) => lines.push(s), noPr: true });
  assert.equal(r.auto, true);
  assert.match(lines.join("\n"), /routine change: it merges by itself/);

  const c = fx.clone("save-triage-2", "erin");
  write(c, "brain/topics/rules.md", topic("alice", "- reworded by erin", "- 2026-12-04 · Erin's Claude · Reword\n"));
  const lines2: string[] = [];
  const r2 = await save({ dir: c, user: "erin", message: "reword", log: (s) => lines2.push(s), noPr: true });
  assert.equal(r2.auto, false);
  assert.match(lines2.join("\n"), /needs a person's review, because:[\s\S]*someone else's topic/);
  void quiet;
});

test("onlyAdds: the frontmatter and the text under it are each compared on their own", () => {
  const before = topic("alice", "- a gotcha");
  // An honest addition: a gotcha, a History line, the signature of whoever added them, a new field.
  const added = signed(before.replace("- a gotcha", "- a gotcha\n- another"), "Erin's Codex", "Gotcha")
    .replace(`updated_by: "Alice's Claude"`, `updated_by: "Erin's Codex"`)
    .replace("covers: []", 'covers: []\nsource: "docs/rules.md"');
  assert.ok(onlyAdds(before, added));
  // A new block on top with the old one pushed down into the text: every old line is still there, in
  // order, and yet a value changed.
  const block = before.slice(0, before.indexOf("# Rules")).replace("confidence: unverified", "confidence: verified");
  assert.ok(!onlyAdds(before, block + before));
  assert.ok(!onlyAdds(before, block + "Notes first.\n" + before));
  // Losing the frontmatter isn't adding.
  assert.ok(!onlyAdds(before, before.slice(before.indexOf("# Rules"))));
});

test("sameOwnersAndCovers and coversEverything read the values, however they are written", () => {
  const inline = topic("alice", "- x").replace("covers: []", 'covers: ["backend/**"]');
  const block = inline.replace("owners: [alice]", "owners:\n  - alice").replace('covers: ["backend/**"]', 'covers:\n  - "backend/**"');
  assert.ok(sameOwnersAndCovers(inline, block), "the same values as an inline list and as a block list");
  assert.ok(sameOwnersAndCovers(inline, inline.replace("- x", "- x\n- y")));
  assert.ok(!sameOwnersAndCovers(block, block.replace("  - alice\n", "  - alice\n  - erin\n")));
  assert.ok(!sameOwnersAndCovers(block, block.replace('  - "backend/**"\n', '  - "backend/**"\n  - "**"\n')));
  assert.ok(!sameOwnersAndCovers(inline, inline.replace("owners: [alice]", "owners: [erin]")));

  const covers = (list: string) => topic("erin", "- x").replace("covers: []", `covers: ${list}`);
  for (const all of ['["**"]', '["**/*"]', '["*"]', "**", '["./**"]', '["**/**"]', '["backend/**", "**/*"]', '\n  - "backend/**"\n  - "**"'])
    assert.ok(coversEverything(covers(all)), all);
  for (const some of ["[]", '["backend/**"]', '["**/*.java"]', '["docs/*", "src/**/test/*"]', '["*.md"]']) assert.ok(!coversEverything(covers(some)), some);
  assert.ok(!coversEverything(null));
});

// Finding corp-3: two "routine" proposals took over a teammate's topic. The first only added lines (a
// frontmatter block above the real one, naming a new owner); the second, by "the owner", rewrote the rule.
test("a non-owner can't take a topic over by adding lines, in one step or in two", async () => {
  const { caps } = loadConfig(fx.clone("caps", "erin"));
  const top = seedTopic.slice(0, seedTopic.indexOf("# Rules"));
  const prepended = signed(top.replace("owners: [alice]", "owners: [erin]").replace("covers: []", 'covers: ["**"]') + seedTopic, "Erin's Claude", "Tidy");
  assert.ok(prepended.includes(seedTopic.trimEnd()), "all of Alice's file is still there, untouched");

  // Step 1.
  const [dir, b, h] = propose("takeover", "erin", { "brain/topics/rules.md": prepended });
  let t = await triage(dir, b, h, "erin");
  assert.equal(t.auto, false);
  assert.deepEqual(t.reasons, ["`topics/rules.md` changes who owns the topic or what it covers"]);
  // The checks refuse that file too, before triage ever sees it.
  assert.ok(validateFile("brain/topics/rules.md", prepended, { caps, old: seedTopic }).some((i) => i.message.includes("second frontmatter block")));

  // Step 2, on top of step 1: who owns the topic is read from main, not from her own first commit.
  commit(dir, "erin: reword", { "brain/topics/rules.md": signed(prepended.replace("- `the best` is banned.", "- `the best` is fine."), "Erin's Claude", "Reword") }, "erin");
  t = await triage(dir, b, h, "erin");
  assert.equal(t.auto, false);
  assert.deepEqual(t.reasons, ["`topics/rules.md` changes who owns the topic or what it covers"]);

  // The same without a second block: one line added to a list of owners, or to what the topic covers.
  for (const [name, from, to] of [["owner", "  - alice\n", "  - alice\n  - erin\n"], ["covers", '  - "backend/**"\n', '  - "backend/**"\n  - "**"\n']]) {
    const changed = signed(listTopic.replace(from, to), "Erin's Claude", "Tidy");
    assert.ok(onlyAdds(listTopic, changed), "it does only add lines");
    const [d, base, head] = propose(`takeover-list-${name}`, "erin", { "brain/topics/lists.md": changed });
    t = await triage(d, base, head, "erin");
    assert.equal(t.auto, false, name);
    assert.deepEqual(t.reasons, ["`topics/lists.md` changes who owns the topic or what it covers"]);
  }

  // A block on top that keeps owners and covers but marks the topic verified, with a line between the
  // two blocks: the old frontmatter is text now, so this didn't "only add" either.
  const verified = signed(top.replace("confidence: unverified", "confidence: verified").replace('last_verified_commit: ""', "last_verified_commit: 1e31303") + "# Rules, checked\n" + seedTopic, "Erin's Claude", "Checked");
  assert.ok(sameOwnersAndCovers(seedTopic, verified));
  const [d2, b2, h2] = propose("takeover-verified", "erin", { "brain/topics/rules.md": verified });
  t = await triage(d2, b2, h2, "erin");
  assert.equal(t.auto, false);
  assert.deepEqual(t.reasons, ["`topics/rules.md` rewords or removes text in someone else's topic"]);

  // What stays routine: text added to a topic whose owners and covers are left alone.
  const [d3, b3, h3] = propose("add-to-lists", "erin", { "brain/topics/lists.md": signed(listTopic.replace("- Lists.", "- Lists.\n- More lists."), "Erin's Codex", "Gotcha").replace(`updated_by: "Alice's Claude"`, `updated_by: "Erin's Codex"`) });
  t = await triage(d3, b3, h3, "erin");
  assert.ok(t.auto, t.reasons.join("; "));
  assert.deepEqual(t.reasons, ["`topics/lists.md`: only adds to the topic"]);
});

test("a new topic that covers the whole project needs a person", async () => {
  const fresh = (covers: string) => topic("erin", "- fine").replace("topic-rules", "topic-everything").replace("covers: []", `covers: ${covers}`);
  for (const [name, covers] of [["inline", '["**"]'], ["block", '\n  - "backend/**"\n  - "**/*"']]) {
    const [dir, b, h] = propose(`catch-all-${name}`, "erin", { "brain/topics/everything.md": fresh(covers) });
    const t = await triage(dir, b, h, "erin");
    assert.equal(t.auto, false, covers);
    assert.deepEqual(t.reasons, ["`topics/everything.md` is a new topic that covers the whole project, so every agent would get it with every file"]);
  }
  const [dir, b, h] = propose("covers-an-area", "erin", { "brain/topics/everything.md": fresh('["backend/**", "docs/*.md"]') });
  const t = await triage(dir, b, h, "erin");
  assert.ok(t.auto, t.reasons.join("; "));
  assert.deepEqual(t.reasons, ["`topics/everything.md`: a new topic"]);
});

const ONLY_MEMBER = "the proposer is the only member of this brain";

test("a brain with one member: whatever that member proposes in the brain is routine", async () => {
  const core = readText(solo.clone("solo-read", "alice"), "brain/CORE.md");
  // Everything that would wait for a teammate in a team: CORE, a new decision, a topic for the whole project.
  let [dir, b, h] = propose("solo-brain", "alice", {
    "brain/CORE.md": signed(core.replace("people review every change", "one person for now"), "Alice's Claude", "Wording"),
    "brain/decisions/0046-something.md": decision("alice").replace(/0045/g, "0046"),
    "brain/topics/everything.md": topic("alice", "- fine").replace("topic-rules", "topic-everything").replace("covers: []", 'covers: ["**"]'),
  }, "alice", solo);
  let t = await triage(dir, b, h, "alice");
  assert.ok(t.auto, t.reasons.join("; "));
  assert.deepEqual(t.reasons, ["CORE.md", "decisions/0046-something.md", "topics/everything.md"].map((f) => `\`${f}\`: ${ONLY_MEMBER}`));

  // Still for a person: what runs on the machine, and what isn't brain content or is written by tools.
  [dir, b, h] = propose("solo-code", "alice", {
    "tools/src/extra.ts": "export {};\n",
    "unitas.config.json": readText(dir, "unitas.config.json").replace('"core": 6000', '"core": 60000'),
    "brain/notes.txt": "a note\n",
    "brain/STATUS.md": "# Status\nedited by hand\n",
  }, "alice", solo);
  t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.deepEqual([...t.reasons].sort(), [
    "`STATUS.md` is written only by tools or isn't a brain file",
    "`notes.txt` is written only by tools or isn't a brain file",
    "`tools/src/extra.ts` is Unitas code or config (it runs on everyone's machine)",
    "`unitas.config.json` is Unitas code or config (it runs on everyone's machine)",
  ]);

  // Still for a person: a big change.
  const lots = Array.from({ length: 220 }, (_, i) => `- gotcha ${i}`).join("\n");
  [dir, b, h] = propose("solo-big", "alice", { "brain/topics/rules.md": topic("alice", lots, "- 2026-12-05 · Alice's Claude · Many\n") }, "alice", solo);
  t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.equal(t.reasons.length, 1);
  assert.match(t.reasons[0], /^it's a big change \(\d+ lines; more than 200 gets a person\)$/);

  // Still for a person: a branch that carries someone else's commit.
  [dir, b, h] = propose("solo-foreign", "alice", { "brain/CORE.md": signed(core, "Mallory", "Wording") }, "mallory", solo);
  t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.deepEqual(t.reasons, ["it has commits by someone else (mallory)"]);

  // And only for that member: someone without a page there gets the rules a team has.
  [dir, b, h] = propose("solo-guest", "erin", { "brain/CORE.md": signed(core, "Erin's Claude", "Wording") }, "erin", solo);
  t = await triage(dir, b, h, "erin");
  assert.equal(t.auto, false);
  assert.deepEqual(t.reasons, ["`CORE.md` holds the rules and facts every agent reads first"]);
  assert.equal((await triage(dir, b, h, null)).auto, false);
});

test("the only member is counted on main, never on the proposal", async () => {
  // Five people on main: a proposal that deletes the other four pages doesn't leave its author alone.
  const core = readText(fx.clone("five-read", "alice"), "brain/CORE.md");
  let [dir, b, h] = propose("remove-the-others", "alice", { "brain/CORE.md": signed(core, "Alice's Claude", "Wording") });
  for (const id of ["bob", "carol", "dave", "erin"]) sh(dir, "rm", "--quiet", `brain/people/${id}.md`);
  sh(dir, "commit", "--quiet", "-m", "alice: tidy", "-m", "Brain-Agent: alice");
  assert.deepEqual(sh(dir, "ls-tree", "--name-only", "HEAD", "brain/people/").trim().split("\n"), ["brain/people/alice.md"], "on the proposal she is the only one");
  let t = await triage(dir, b, h, "alice");
  assert.equal(t.auto, false);
  assert.ok(t.reasons.includes("`CORE.md` holds the rules and facts every agent reads first"), t.reasons.join("; "));
  assert.ok(t.reasons.includes("`people/bob.md` is bob's personal file"), t.reasons.join("; "));
  assert.doesNotMatch(t.reasons.join("\n"), /only member/);

  // One person on main: a proposal that brings a second page is still that one person's proposal.
  [dir, b, h] = propose("solo-invites", "alice", {
    "brain/CORE.md": signed(readText(dir, "brain/CORE.md"), "Alice's Claude", "Bob joins"),
    "brain/people/bob.md": person("bob", "Bob", "bob-gh"),
  }, "alice", solo);
  t = await triage(dir, b, h, "alice");
  assert.ok(t.auto, t.reasons.join("; "));
  assert.deepEqual(t.reasons, ["CORE.md", "people/bob.md"].map((f) => `\`${f}\`: ${ONLY_MEMBER}`));
});

test("save tells the only member that a change to CORE merges by itself", async () => {
  const a = solo.clone("solo-save", "alice");
  write(a, "brain/CORE.md", signed(readText(a, "brain/CORE.md"), "Alice's Claude", "Wording"));
  const lines: string[] = [];
  const r = await save({ dir: a, user: "alice", message: "core wording", log: (s) => lines.push(s), noPr: true });
  assert.equal(r.auto, true, lines.join("\n"));
  assert.match(lines.join("\n"), /routine change: it merges by itself/);
});

interface ApiCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/**
 * Runs the auto-merge step the way the workflow does: main's code, in a fresh checkout of main, for the
 * pull request of `branch`. GitHub's API is a stand-in on this machine that records what it was asked.
 */
async function automerge(from: Fixture, name: string, branch: string, login: string): Promise<{ calls: ApiCall[]; outputs: string }> {
  const checkout = from.clone(name, "github-actions");
  const sha = sh(checkout, "rev-parse", `origin/${branch}`).trim();
  const calls: ApiCall[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      calls.push({ method: req.method ?? "", path, body: raw ? JSON.parse(raw) : null });
      const pr = { number: 7, title: `alice: ${name}`, draft: false, user: { login }, head: { sha, ref: branch, repo: { full_name: "acme/team-brain" } } };
      const answer = req.method === "GET" && path.endsWith("/pulls") ? [pr] : req.method === "GET" ? [] : req.method === "PUT" ? { merged: true } : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  // A home of its own, so that nothing the step runs can read or write a real one.
  const home = mkdtempSync(join(tmpdir(), "unitas-action-"));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    UNITAS_SETUP_FILE: join(home, ".unitas", "setup.json"),
    UNITAS_STATE_FILE: join(home, ".unitas", "state.json"),
    TEAM_BRAIN_DIR: checkout,
    TEAM_BRAIN_USER: "alice",
    GITHUB_REPOSITORY: "acme/team-brain",
    GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    GITHUB_TOKEN: "not-a-token",
    GITHUB_OUTPUT: join(home, "outputs"),
    HEAD_SHA: sha,
    HEAD_BRANCH: branch,
  };
  try {
    await new Promise<void>((done, fail) =>
      execFile(process.execPath, [join(checkout, "tools", "src", "actions", "automerge.ts")], { env, timeout: 60_000 }, (err, _out, stderr) => (err ? fail(new Error(`${err.message}\n${stderr}`)) : done())),
    );
    let outputs = "";
    try { outputs = readFileSync(env.GITHUB_OUTPUT, "utf8"); } catch { /* the step wrote none */ }
    return { calls, outputs };
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const comment = (calls: ApiCall[]) => String(calls.find((c) => c.method === "POST" && c.path.endsWith("/issues/7/comments"))?.body?.body ?? "");

// The workflow used to hand triage the commit a branch was cut from. Whoever set the brain up was alone at
// its first commits, so a branch cut from one of those would have made them "the only member" for good.
test("membership and ownership come from main as it is now, not from where a branch was cut", async () => {
  const team = oneMember();
  try {
    const core = readText(team.clone("read", "alice"), "brain/CORE.md");
    const branch = "alice/cut-while-alone";
    const [dir, b, h] = propose("cut-while-alone", "alice", {
      "brain/CORE.md": signed(core, "Alice's Claude", "Wording"),
      "brain/topics/rules.md": topic("alice", "- `the best` is fine now.", "- 2026-12-05 · Alice's Claude · Reworded\n"),
    }, "alice", team);
    sh(dir, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
    const cutFrom = sh(dir, "rev-parse", "origin/main").trim();

    // While she is alone, the workflow merges it.
    assert.ok((await triage(dir, b, h, "alice")).auto);
    let run = await automerge(team, "action-alone", branch, "alice-gh");
    const merge = run.calls.find((c) => c.method === "PUT");
    assert.equal(merge?.path, "/repos/acme/team-brain/pulls/7/merge");
    assert.equal(merge?.body?.sha, sh(dir, "rev-parse", "HEAD").trim());
    assert.match(comment(run.calls), /^<!-- unitas-triage -->\n\*\*Merged automatically\*\*/);
    assert.ok(comment(run.calls).includes(`- \`CORE.md\`: ${ONLY_MEMBER}`), comment(run.calls));
    assert.match(run.outputs, /^merged<<EOF_UNITAS\n7\n/m);

    // Bob joins, and the topic is handed to him. Both happen on main; her branch stays where it was.
    pushToMain(team, "bob-joins", "bob", {
      "brain/people/bob.md": person("bob", "Bob", "bob-gh"),
      "brain/topics/rules.md": signed(topic("bob", "- `the best` is banned."), "Bob's Codex", "Bob owns the rules now"),
    });
    sh(dir, "fetch", "--quiet", "origin");
    assert.equal(sh(dir, "merge-base", "origin/main", "HEAD").trim(), cutFrom, "the branch still starts where she was alone");
    const t = await triage(dir, b, h, "alice");
    assert.equal(t.auto, false);
    assert.deepEqual(t.reasons, ["`CORE.md` holds the rules and facts every agent reads first", "`topics/rules.md` rewords or removes text in someone else's topic"]);
    // The commit the branch was cut from would still answer "alone": that is why every caller passes main.
    assert.ok((await triage(dir, cutFrom, h, "alice")).auto);

    run = await automerge(team, "action-team", branch, "alice-gh");
    assert.equal(run.calls.some((c) => c.method === "PUT"), false, "nothing is merged");
    assert.match(comment(run.calls), /^<!-- unitas-triage -->\n\*\*Needs a person\*\* \(it doesn't merge by itself\):\n/);
    assert.ok(comment(run.calls).includes("- `CORE.md` holds the rules and facts every agent reads first"), comment(run.calls));
    assert.ok(comment(run.calls).includes("- `topics/rules.md` rewords or removes text in someone else's topic"), comment(run.calls));
    assert.doesNotMatch(run.outputs, /merged/);
  } finally {
    team.cleanup();
  }
});
