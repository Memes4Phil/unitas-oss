// Triage: which brain proposals merge by themselves and which need a person.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { fixture, sh, write, readText, type Fixture } from "./helpers.ts";
import { triage, onlyAdds } from "../src/triage.ts";
import { save } from "../src/save.ts";

let fx: Fixture;
let seedTopic: string;
before(() => {
  fx = fixture();
  // A topic owned by Alice and a decision owned by Erin on main.
  const alice = fx.clone("seed-triage", "alice");
  write(alice, "brain/topics/rules.md", topic("alice", "- `the best` is banned."));
  write(alice, "brain/decisions/0045-remove-products.md", decision("erin"));
  sh(alice, "add", "-A");
  sh(alice, "commit", "--quiet", "-m", "seed", "-m", "Brain-Agent: alice");
  sh(alice, "push", "--quiet", "origin", "main");
  seedTopic = readText(alice, "brain/topics/rules.md");
});
after(() => fx.cleanup());
const quiet = () => {};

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
function propose(name: string, user: string, files: Record<string, string>, agent = user): [string, string, string] {
  const dir = fx.clone(name, user);
  sh(dir, "switch", "--quiet", "-c", `${user}/${name}`);
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "--quiet", "-m", `${user}: ${name}`, "-m", `Brain-Agent: ${agent}`);
  return [dir, "origin/main", "HEAD"];
}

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
  assert.match(t.reasons.join(), /rules and facts every Claude reads first/);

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
