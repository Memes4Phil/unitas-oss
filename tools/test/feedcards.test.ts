// The Discord posts: what the review card and the feed say at each step of a brain pull request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanTitle, cardId, withCardId, parseTriage, reviewCard, mergedPost, reviewPing, directPost, status, reviewer, avatarOf, COLORS, type CardInput, type CardReview } from "../src/feedcards.ts";
import { agentName, type Person } from "../src/brain.ts";

const ids = ["alice", "erin", "carol", "dave", "bob"];
const names: Record<string, string> = { "alice-gh": "Alice", "erin-gh": "Erin", "carol-gh": "Carol", "juergen-gh": "Jürgen", "maryann-gh": "Mary Ann" };
const nameOf = (l: string) => names[l] ?? l;
const triageComment = "<!-- unitas-triage -->\n**Needs a person** (it doesn't merge by itself):\n- `library/INDEX.md` is in the library (project files and data)\n\nAnyone but the proposer can review it with `/unitas:review`.";

function input(over: Partial<CardInput["pr"]> = {}, reviews: CardReview[] = [], triage = triageComment): CardInput {
  return {
    pr: { number: 31, title: "erin: erin: handoff: product data", html_url: "https://github.com/x/y/pull/31", state: "open", merged: false, user: { login: "erin-gh" }, head: { ref: "erin/handoff" }, body: "Proposed by Erin's Claude.", ...over },
    files: [{ filename: "brain/library/INDEX.md", additions: 2, deletions: 0, patch: "@@ -1 +1 @@\n+- Check the file's hidden metadata too" }],
    reviews,
    triage: parseTriage(triage),
    proposer: "Erin's Claude",
    proposerName: "Erin",
    ids,
    nameOf,
  };
}
const approve: CardReview = { user: { login: "alice-gh" }, state: "APPROVED", body: "Approved by Alice's Claude: one added cleaning rule, checks green." };

test("titles lose the doubled person prefix and the (#n) suffix", () => {
  assert.equal(cleanTitle("erin: erin: handoff: product data", ids), "handoff: product data");
  assert.equal(cleanTitle("alice: Nightly curate 2026-12-04 (#40)", ids), "Nightly curate 2026-12-04");
  assert.equal(cleanTitle("tools: auto-merge fix", ids), "tools: auto-merge fix");
});

test("the card id round-trips through the PR body and replaces an old one", () => {
  const body = withCardId("Proposed by Erin's Claude.", "123");
  assert.equal(cardId(body), "123");
  assert.equal(cardId(withCardId(body, "456")), "456");
  assert.equal((withCardId(body, "456").match(/unitas-discord/g) ?? []).length, 1);
  assert.equal(cardId(null), null);
});

test("a fresh PR is yellow and says checks are running", () => {
  const c = reviewCard(input({}, [], ""));
  assert.equal(c.color, COLORS.waiting);
  assert.match(c.description ?? "", /Checks running/);
  assert.equal(c.title, "PR #31 · handoff: product data");
});

test("a PR that needs a person is yellow, says why and who may review", () => {
  const c = reviewCard(input());
  assert.equal(c.color, COLORS.waiting);
  assert.match(c.description ?? "", /Waiting for a review.*Anyone but Erin.*\/unitas:review 31/);
  assert.match(c.description ?? "", /library\/INDEX\.md is in the library/);
  assert.match(c.description ?? "", /```diff/);
});

test("a reviewed and merged PR turns green, names the reviewer and drops the diff", () => {
  const c = reviewCard(input({ state: "closed", merged: true, merged_by: { login: "alice-gh" } }, [approve]));
  assert.equal(c.color, COLORS.done);
  assert.match(c.title, /^✅ PR #31/);
  assert.match(c.description ?? "", /Reviewed and merged.*approved by Alice's Claude/);
  assert.match(c.description ?? "", /✅ Alice's Claude approved: one added cleaning rule/);
  assert.doesNotMatch(c.description ?? "", /```diff|Why it needs a person/);
});

test("an automatic merge is green and says no review was needed", () => {
  const auto = "<!-- unitas-triage -->\n**Merged automatically** (routine change, checks green):\n- only your own topic";
  const i = input({ state: "closed", merged: true, merged_by: { login: "github-actions[bot]" } }, [], auto);
  assert.match(status(i).line, /Merged automatically/);
  assert.match(mergedPost(i).description ?? "", /routine change[\s\S]*only your own topic/);
});

test("changes requested turn the card orange; a later approval by the same person wins", () => {
  const changes: CardReview = { user: { login: "carol-gh" }, state: "CHANGES_REQUESTED", body: "Carol's Claude: the path is wrong." };
  assert.equal(reviewCard(input({}, [changes])).color, COLORS.changes);
  const later: CardReview = { ...changes, state: "APPROVED", body: "Approved by Carol's Claude: fixed." };
  assert.match(status(input({}, [changes, later])).line, /Approved.*Carol's Claude.*waiting to be merged/);
});

test("changes requested on a brain PR: the proposer's agent fixes it, whichever agent that is", () => {
  const changes: CardReview = { user: { login: "carol-gh" }, state: "CHANGES_REQUESTED", body: "Carol's Claude: the path is wrong." };
  assert.equal(status(input({}, [changes])).line, "🟠 **Changes requested** by Carol's Claude. Erin's agent fixes it and saves again.");
});

// Teams mix agents: a review is signed "<Name>'s <agent>", and the agent can be any.
test("a review signed by any agent shows that signature", () => {
  const by = (login: string, body: string) => reviewer({ user: { login }, state: "COMMENTED", body }, nameOf);
  assert.deepEqual(by("alice-gh", "Approved by Alice's Claude: one added cleaning rule."), { who: "Alice's Claude", text: "one added cleaning rule." });
  assert.deepEqual(by("erin-gh", "Approved by Erin's Codex: paths and symbols checked against main."), { who: "Erin's Codex", text: "paths and symbols checked against main." });
  assert.deepEqual(by("erin-gh", "Approved by Erin's agent: paths checked."), { who: "Erin's agent", text: "paths checked." });
  assert.deepEqual(by("erin-gh", "Approved by Erin's codex. Paths checked."), { who: "Erin's codex", text: "Paths checked." });
  assert.deepEqual(by("carol-gh", "Carol's Codex: the path is wrong."), { who: "Carol's Codex", text: "the path is wrong." });
  assert.deepEqual(by("carol-gh", "Carol's agent: the path is wrong."), { who: "Carol's agent", text: "the path is wrong." });
  // An agent whose name is more than one word, when the colon follows it.
  assert.deepEqual(by("carol-gh", "Approved by Carol's Gemini CLI: checked."), { who: "Carol's Gemini CLI", text: "checked." });
  assert.deepEqual(by("carol-gh", "Carol's Copilot CLI: the path is wrong."), { who: "Carol's Copilot CLI", text: "the path is wrong." });
  assert.deepEqual(by("alice-gh", "Approved by Alice's Claude: One Added Rule: fine."), { who: "Alice's Claude", text: "One Added Rule: fine." });
  // Names aren't all one plain word.
  assert.deepEqual(by("juergen-gh", "Approved by Jürgen's Codex: checked."), { who: "Jürgen's Codex", text: "checked." });
  assert.deepEqual(by("juergen-gh", "Jürgen's Claude: the path is wrong."), { who: "Jürgen's Claude", text: "the path is wrong." });
  assert.deepEqual(by("maryann-gh", "Approved by Mary Ann's Claude: checked."), { who: "Mary Ann's Claude", text: "checked." });
  assert.deepEqual(by("maryann-gh", "Mary Ann's Codex: the path is wrong."), { who: "Mary Ann's Codex", text: "the path is wrong." });
  // Signed the way reviews were before, with or without the colon, from any account.
  assert.deepEqual(by("someone", "Carol's Claude - the path is wrong."), { who: "Carol's Claude", text: "the path is wrong." });
  assert.deepEqual(by("unitas-bot", "Unitas for Carol: not approved. The path is wrong."), { who: "Unitas for Carol", text: "not approved. The path is wrong." });

  // On the card and in the feed.
  const approve: CardReview = { user: { login: "erin-gh" }, state: "APPROVED", body: "Approved by Erin's Codex: paths and symbols checked against main." };
  assert.match(status(input({ user: { login: "alice-gh" } }, [approve])).line, /Approved\*\* by Erin's Codex, waiting to be merged/);
  const merged = input({ state: "closed", merged: true, merged_by: { login: "erin-gh" } }, [approve]);
  assert.match(reviewCard(merged).description ?? "", /✅ Erin's Codex approved: paths and symbols checked against main\./);
  assert.match(mergedPost(merged).description ?? "", /> Erin's Codex: paths and symbols checked/);
  const ping = reviewPing({ user: { login: "carol-gh" }, state: "CHANGES_REQUESTED", body: "Carol's Codex: the path is wrong." }, input().pr, ids, nameOf);
  assert.equal(ping?.description, "the path is wrong.");
});

test("a sentence that starts with someone's name is not a signature", () => {
  const by = (login: string, body: string) => reviewer({ user: { login }, state: "COMMENTED", body }, nameOf);
  for (const body of [
    "Erin's change looks good.",
    "Erin's PR: the path in the second gotcha is wrong.",
    "Erin's Rules.java change is wrong: see line 3.",
    "Alice's Note: fine, but written about Alice by Carol.",
  ])
    assert.deepEqual(by("carol-gh", body), { who: "Carol", text: body }, body);
  // The two-or-three-word form needs its colon, or the words belong to the text.
  assert.deepEqual(by("alice-gh", "Approved by Alice's Claude Looks Good To Me"), { who: "Alice's Claude", text: "Looks Good To Me" });
});

test("a person's agent posts with that person's picture, whatever the agent is called", () => {
  const people = [
    { id: "erin", name: "Erin", avatar: "https://example.com/erin.png" },
    { id: "carol", name: "Carol", avatar: "" },
    { id: "bob", name: "Bob", avatar: "javascript:alert(1)" },
  ];
  // The name the tools give a person's agent, and the names agents sign with.
  assert.equal(avatarOf(agentName(people as Person[], "erin"), people), "https://example.com/erin.png");
  for (const who of ["Erin's agent", "Erin's Claude", "Erin's Codex", "Erin's Gemini CLI"]) assert.equal(avatarOf(who, people), "https://example.com/erin.png", who);
  // The person, the bot, and people without a usable picture get the webhook's own.
  for (const who of ["Erin", "Unitas for Erin", "Unitas", "Erinn's agent", "Carol's Claude", "Bob's Claude", "erin-gh"]) assert.equal(avatarOf(who, people), undefined, who);
});

test("closed without merging is grey", () => {
  assert.equal(reviewCard(input({ state: "closed", merged: false })).color, COLORS.closed);
});

test("the feed post for a merged PR lists the files and the reviewer's note", () => {
  const p = mergedPost(input({ state: "closed", merged: true, merged_by: { login: "alice-gh" } }, [approve]));
  assert.equal(p.title, "✅ handoff: product data");
  assert.match(p.description ?? "", /`library\/INDEX\.md` \+2 −0/);
  assert.match(p.description ?? "", /> Alice's Claude: one added cleaning rule/);
});

test("pings only for comments and change requests with text", () => {
  const pr = input().pr;
  assert.equal(reviewPing(approve, pr, ids, nameOf), null);
  assert.equal(reviewPing({ user: { login: "erin-gh" }, state: "COMMENTED", body: "" }, pr, ids, nameOf), null);
  const p = reviewPing({ user: { login: "carol-gh" }, state: "COMMENTED", body: "Carol's Claude: is Q-0010 still open?" }, pr, ids, nameOf);
  assert.match(p?.title ?? "", /^💬 Commented on PR #31 · handoff/);
  assert.equal(p?.description, "is Q-0010 still open?");
});

test("a save straight to main says it needed no review", () => {
  const p = directPost("alice: alice: handoff", ["brain/people/alice.md"], "abcdef1234", ids);
  assert.equal(p.title, "handoff");
  assert.match(p.footer?.text ?? "", /straight to main.*abcdef1/);
});

test("save doesn't double the person prefix in commit and PR titles", async () => {
  const { subjectFor } = await import("../src/save.ts");
  assert.equal(subjectFor("erin", "erin: handoff: product data"), "erin: handoff: product data");
  assert.equal(subjectFor("erin", "handoff"), "erin: handoff");
});

test("Unitas's reviews show who she reviewed for", () => {
  const rin: CardReview = { user: { login: "unitas-bot" }, state: "APPROVED", body: "Approved by Unitas for Carol: claims checked against main." };
  assert.match(status(input({}, [rin])).line, /Approved.*Unitas for Carol/);
  assert.match(reviewCard(input({}, [rin])).description ?? "", /✅ Unitas for Carol approved: claims checked against main/);
});

test("an author's own brain PR approved through Unitas shows who asked", () => {
  const own: CardReview = { user: { login: "unitas-bot-gh" }, state: "APPROVED", body: "Approved by Unitas, asked by the author Alice: topic checked against main." };
  assert.match(status(input({}, [own])).line, /Approved.*Unitas, asked by the author Alice/);
});

// Project pull requests (the project repo runs feed.ts with UNITAS_PROJECT=1).
function projectInput(over: Partial<CardInput["pr"]> = {}, reviews: CardReview[] = []): CardInput {
  return {
    ...input({ number: 30, title: "fix: rule gaps from the first real model run (decision 48)", user: { login: "alice-gh" }, head: { ref: "fix/rule-gaps" }, body: "Closes the rule gaps.", ...over }, reviews, ""),
    files: [{ filename: "backend/src/main/java/com/example/shop/pipeline/Rules.java", additions: 60, deletions: 4, patch: "@@ -1 +1 @@\n+fit_tip" }],
    triage: null,
    proposer: "Alice",
    proposerName: "Alice",
    project: true,
  };
}
const erinApproves: CardReview = { user: { login: "erin-gh" }, state: "APPROVED", body: "Checked every rule against the tests." };

test("a project PR card says Project PR, who opened it, and how to get a review", () => {
  const c = reviewCard(projectInput());
  assert.equal(c.title, "Project PR #30 · fix: rule gaps from the first real model run (decision 48)");
  assert.equal(c.color, COLORS.waiting);
  assert.match(c.description ?? "", /Waiting for a review.*Anyone but Alice.*`\/review 30` with repo project/);
  assert.doesNotMatch(c.description ?? "", /Checks running|\/unitas:review|Why it needs a person/);
  assert.match(c.description ?? "", /`backend\/src\/main\/java\/com\/example\/shop\/pipeline\/Rules.java` \+60 −4/);
  assert.match(c.footer?.text ?? "", /^Opened by Alice · this card updates itself/);
});

test("a project PR turns orange, then green, like a brain PR", () => {
  const changes: CardReview = { user: { login: "erin-gh" }, state: "CHANGES_REQUESTED", body: "Please add a test for runs large." };
  const asked = reviewCard(projectInput({}, [changes]));
  assert.equal(asked.color, COLORS.changes);
  assert.match(asked.description ?? "", /Changes requested.*Erin\. Alice fixes it and pushes again\./);
  const merged = reviewCard(projectInput({ state: "closed", merged: true, merged_by: { login: "alice-gh" } }, [erinApproves]));
  assert.equal(merged.color, COLORS.done);
  assert.match(merged.title, /^✅ Project PR #30/);
  assert.match(merged.description ?? "", /Reviewed and merged.*approved by Erin/);
});

test("a closed project PR says nothing changed in the project", () => {
  assert.match(status(projectInput({ state: "closed" })).line, /Nothing changed in the project/);
});

test("project feed posts and review pings say Project PR", () => {
  const merged = projectInput({ state: "closed", merged: true, merged_by: { login: "alice-gh" } }, [erinApproves]);
  assert.equal(mergedPost(merged).footer?.text, "Project PR #30 · merged");
  const comment: CardReview = { user: { login: "erin-gh" }, state: "COMMENTED", body: "Looks good so far." };
  assert.match(reviewPing(comment, merged.pr, ids, nameOf, true)?.title ?? "", /^💬 Commented on Project PR #30/);
  assert.match(reviewPing(comment, merged.pr, ids, nameOf)?.title ?? "", /^💬 Commented on PR #30/);
});
