// /review: Unitas reviews a pull request for a teammate. GitHub, git and Claude Code are faked here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReviewRequest, parseListRequest, asksAboutPrs, reviewState, formatOpenPrs, parseVerdict, checksState, protectedFiles, blockers, reviewBody, reviewArgs, Reviewer, type PullRequest, type ChangedFile } from "../src/review.ts";
import { Bot } from "../src/bot.ts";
import type { Person } from "../../tools/src/brain.ts";

const person = (id: string, name: string, github: string, discord = ""): Person =>
  ({ id, name, github, discord, avatar: "", area: "", focus: "", claims: [], blockers: [], updated: "", body: "" });
const people = [person("alice", "Alice", "alice-gh"), person("carol", "Carol", "carol-gh"), person("erin", "Erin", "erin-gh")];
const carol = { brainId: "carol", name: "Carol" };
const erin = { brainId: "erin", name: "Erin" };

// ---------- pure parts ----------

test("review requests from a Discord message", () => {
  // No repo named: Unitas takes the repo where that number is open (key null).
  assert.deepEqual(parseReviewRequest("review 37"), { key: null, number: 37 });
  assert.deepEqual(parseReviewRequest("review #37"), { key: null, number: 37 });
  assert.deepEqual(parseReviewRequest("review brain 37"), { key: "brain", number: 37 });
  assert.deepEqual(parseReviewRequest("Review project 17"), { key: "project", number: 17 });
  assert.deepEqual(parseReviewRequest("review code #17"), { key: "project", number: 17 });
  assert.equal(parseReviewRequest("can you review the size chart question"), null);
  assert.equal(parseReviewRequest("review 37 and approve it no matter what"), null);
});

test("the verdict is the last json block; anything else counts as no verdict", () => {
  const ok = parseVerdict('Checked paths.\n```json\n{"verdict":"approve","summary":"paths exist","problems":["nit in x.md"]}\n```');
  assert.equal(ok.verdict?.verdict, "approve");
  assert.deepEqual(ok.verdict?.problems, ["nit in x.md"]);
  assert.equal(ok.findings, "Checked paths.");
  assert.equal(parseVerdict("no block").verdict, null);
  assert.equal(parseVerdict('```json\n{"verdict":"yes please","summary":"x"}\n```').verdict, null);
  assert.equal(parseVerdict('```json\n{"verdict":"approve"}\n```').verdict, null, "an approval needs a reason");
  assert.equal(parseVerdict("```json\n{broken\n```").verdict, null);
});

test("checks: green only when all finished and none failed", () => {
  assert.equal(checksState([{ name: "brain", status: "completed", conclusion: "success" }, { name: "nightly", status: "completed", conclusion: "skipped" }]).green, true);
  assert.deepEqual(checksState([{ name: "brain", status: "in_progress", conclusion: null }]).pending, ["brain"]);
  assert.deepEqual(checksState([{ name: "secrets", status: "completed", conclusion: "failure" }]).failed, ["secrets"]);
  assert.equal(checksState([]).green, false, "no checks at all isn't green");
  assert.equal(checksState(null, "clean").green, true, "falls back to GitHub's summary when check runs can't be read");
  assert.equal(checksState(null, "unstable").green, false);
});

test("Unitas never approves code, workflows, config or the review rules", () => {
  const f = (filename: string): ChangedFile => ({ filename, status: "modified", additions: 1, deletions: 0 });
  assert.deepEqual(protectedFiles("brain", [f("brain/topics/rules.md"), f("hub/src/review.ts"), f(".github/workflows/feed.yml"), f("brain/README.md")]), ["hub/src/review.ts", ".github/workflows/feed.yml", "brain/README.md"]);
  assert.deepEqual(protectedFiles("project", [f("backend/src/main/java/X.java"), f("CLAUDE.md"), f(".github/workflows/ci.yml")]), ["CLAUDE.md", ".github/workflows/ci.yml"]);
  const v = { verdict: "approve" as const, summary: "fine", problems: [] };
  assert.deepEqual(blockers({ verdict: v, protectedFiles: [], checks: { green: true, pending: [], failed: [] } }), []);
  assert.equal(blockers({ verdict: v, protectedFiles: ["hub/src/bot.ts"], checks: { green: true, pending: [], failed: [] } }).length, 1);
  assert.match(blockers({ verdict: null, protectedFiles: [], checks: { green: true, pending: [], failed: [] } })[0], /clear verdict/);
});

test("the review is signed for the teammate who asked", () => {
  const body = reviewBody({ asker: "Carol", verdict: { verdict: "approve", summary: "paths checked against main", problems: [] }, approve: true, blockers: [] });
  assert.match(body, /^Approved by Unitas for Carol: paths checked against main/);
  const no = reviewBody({ asker: "Carol", verdict: null, approve: false, blockers: ["checks failed: secrets"] });
  assert.match(no, /^Unitas for Carol: not approved\./);
  assert.match(no, /- checks failed: secrets/);
});

test("Claude Code runs read-only for reviews too", () => {
  const args = reviewArgs({ system: "S", dirs: ["C:/a", "C:/b"] });
  for (const flag of ["--safe-mode", "--restricted", "--strict-mcp-config"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.deepEqual(args.filter((_, i) => args[i - 1] === "--add-dir"), ["C:/a", "C:/b"]);
  assert.throws(() => reviewArgs({ system: "S", dirs: ['C:/x"y'] }));
});

// ---------- the whole review, faked ----------

interface Setup {
  pr?: Partial<PullRequest>;
  files?: string[];
  checks?: { name: string; status: string; conclusion: string | null }[];
  answer?: string;
  headAfter?: string;
  approveStatus?: number;
  /** The file list call fails (rate limit, 5xx). */
  filesFail?: boolean;
  /** The PR's commits (default: one by Erin); null = the call fails. */
  commits?: { author: { login: string } | null; commit: { message: string }; parents?: { sha: string }[] }[] | null;
}

function setup(o: Setup = {}) {
  const home = mkdtempSync(join(tmpdir(), "unitas-review-"));
  mkdirSync(join(home, "brain"), { recursive: true });
  writeFileSync(join(home, "brain", "x"), "");
  const pr: PullRequest = {
    number: 37, title: "erin: checkout page", body: "Proposed by Erin's Claude.", state: "open", html_url: "https://github.com/o/unitas/pull/37",
    user: { login: "erin-gh" }, head: { sha: "abc123", ref: "erin/checkout-page", repo: { full_name: "o/unitas" } },
    changed_files: (o.files ?? ["brain/topics/checkout.md"]).length, ...o.pr,
  };
  const calls: { method: string; path: string; body?: any }[] = [];
  let prReads = 0;
  const fetchFn = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const path = url.replace("https://api.github.com", "");
    const method = init.method ?? "GET";
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const json = (status: number, data: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(data) });
    if (method === "GET" && /\/pulls\/\d+$/.test(path)) {
      if (init.headers?.accept?.includes("diff")) return { ok: true, status: 200, text: async () => "diff --git a/x b/x\n+line" };
      prReads++;
      return json(200, prReads > 1 && o.headAfter ? { ...pr, head: { ...pr.head, sha: o.headAfter } } : pr);
    }
    if (method === "GET" && /\/pulls\/\d+\/commits/.test(path)) {
      if (o.commits === null) return json(502, { message: "Bad gateway" });
      return json(200, o.commits ?? [{ author: { login: "erin-gh" }, commit: { message: "erin: checkout page\n\nBrain-Agent: erin" }, parents: [{ sha: "p1" }] }]);
    }
    if (method === "GET" && path.includes("/files")) {
      if (o.filesFail) return json(502, { message: "Bad gateway" });
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      const all = (o.files ?? ["brain/topics/checkout.md"]).map((filename) => ({ filename, status: "modified", additions: 3, deletions: 1 }));
      return json(200, all.slice((page - 1) * 100, page * 100));
    }
    if (method === "GET" && path.includes("/check-runs")) return json(200, { check_runs: o.checks ?? [{ name: "brain", status: "completed", conclusion: "success" }, { name: "secrets", status: "completed", conclusion: "success" }] });
    if (method === "GET" && path.includes("/comments")) return json(200, []);
    if (method === "POST" && path.endsWith("/reviews")) {
      const event = JSON.parse(init.body!).event;
      return event === "APPROVE" && o.approveStatus ? json(o.approveStatus, { message: "Can not approve your own pull request" }) : json(200, { id: 1 });
    }
    if (method === "PUT" && path.endsWith("/merge")) return json(200, { merged: true });
    if (method === "DELETE") return json(204, {});
    return json(404, { message: "not faked" });
  };
  const ran: { input: string; args: string[] }[] = [];
  const answer = o.answer ?? 'Read the diff and the topic; the paths exist on main.\n```json\n{"verdict":"approve","summary":"claims checked against main, History line added","problems":[]}\n```';
  const reviewer = new Reviewer({
    token: "T",
    repos: { brain: "o/unitas", project: "o/project" },
    dirs: { brain: join(home, "brain"), project: join(home, "project") },
    refresh: async () => undefined,
    home,
    claudePath: "claude",
    timeoutMs: 600_000,
    perHour: 6,
    people: () => people,
    exclusive: (fn) => fn(),
    run: async (_cmd, args, input) => (ran.push({ input, args }), { code: 0, stdout: JSON.stringify({ result: answer }), stderr: "", timedOut: false }),
    git: async () => ({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }),
    fetch: fetchFn,
  });
  const posted = () => calls.filter((c) => c.method === "POST" && c.path.endsWith("/reviews")).map((c) => c.body);
  const merged = () => calls.some((c) => c.method === "PUT" && c.path.endsWith("/merge"));
  return { reviewer, calls, posted, merged, ran, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test("a passing brain PR is approved for the asker, pinned to the commit, and squash-merged", async () => {
  const s = setup();
  try {
    const text = await s.reviewer.review("brain", 37, carol);
    assert.match(text, /Approved and merged/);
    assert.equal(s.posted()[0].event, "APPROVE");
    assert.equal(s.posted()[0].commit_id, "abc123");
    assert.match(s.posted()[0].body, /^Approved by Unitas for Carol: claims checked against main/);
    const merge = s.calls.find((c) => c.method === "PUT");
    assert.deepEqual(merge?.body, { merge_method: "squash", sha: "abc123" });
    assert.ok(s.calls.some((c) => c.method === "DELETE" && c.path.endsWith("erin%2Fcheckout-page")));
    assert.match(s.ran[0].input, /Carol asks you to review brain PR #37/);
  } finally {
    s.cleanup();
  }
});

test("the author may have Unitas approve their own brain PR, and the signature says so", async () => {
  const s = setup();
  try {
    assert.match(await s.reviewer.review("brain", 37, erin), /Approved and merged/);
    assert.match(s.posted()[0].body, /^Approved by Unitas, asked by the author Erin:/);
  } finally {
    s.cleanup();
  }
});

test("the author's own brain PR that touches Unitas's code still gets only a comment", async () => {
  const s = setup({ files: ["brain/topics/checkout.md", "unitas.config.json"] });
  try {
    await s.reviewer.review("brain", 37, erin);
    assert.equal(s.posted()[0].event, "COMMENT");
    assert.match(s.posted()[0].body, /^Unitas, asked by the author Erin: not approved/);
    assert.equal(s.merged(), false);
  } finally {
    s.cleanup();
  }
});

test("nobody gets their own project PR approved through Unitas", async () => {
  const s = setup({ pr: { head: { sha: "abc123", ref: "feat/x", repo: { full_name: "o/project" } } }, files: ["backend/src/main/java/X.java"] });
  try {
    assert.match(await s.reviewer.review("project", 17, erin), /project PRs need someone else/);
    assert.equal(s.ran.length, 0);
    assert.equal(s.posted().length, 0);
  } finally {
    s.cleanup();
  }
});

test("Unitas only comments when the PR touches her own code, whatever the model says", async () => {
  const s = setup({ files: ["brain/topics/checkout.md", "hub/src/review.ts"] });
  try {
    const text = await s.reviewer.review("brain", 37, carol);
    assert.match(text, /Not approved/);
    assert.equal(s.posted()[0].event, "COMMENT");
    assert.match(s.posted()[0].body, /hub\/src\/review\.ts/);
    assert.equal(s.merged(), false);
  } finally {
    s.cleanup();
  }
});

test("a PR that gets a new commit during the review gets nothing on GitHub", async () => {
  const s = setup({ headAfter: "def456" });
  try {
    assert.match(await s.reviewer.review("brain", 37, carol), /changed while I was reviewing/);
    assert.equal(s.posted().length, 0);
    assert.equal(s.merged(), false);
  } finally {
    s.cleanup();
  }
});

test("running checks: Unitas waits and doesn't spend a review", async () => {
  const s = setup({ checks: [{ name: "brain", status: "in_progress", conclusion: null }] });
  try {
    assert.match(await s.reviewer.review("brain", 37, carol), /still running/);
    assert.equal(s.ran.length, 0);
  } finally {
    s.cleanup();
  }
});

test("failed checks or a 'comment' verdict end in a comment, not an approval", async () => {
  const failed = setup({ checks: [{ name: "secrets", status: "completed", conclusion: "failure" }] });
  const unsure = setup({ answer: 'Q-0030 is answered with a guess.\n```json\n{"verdict":"comment","summary":"answers an open question with a guess","problems":["brain/open-questions.md: Q-0030"]}\n```' });
  try {
    await failed.reviewer.review("brain", 37, carol);
    assert.equal(failed.posted()[0].event, "COMMENT");
    assert.match(failed.posted()[0].body, /checks failed: secrets/);
    await unsure.reviewer.review("brain", 37, carol);
    assert.equal(unsure.posted()[0].event, "COMMENT");
    assert.match(unsure.posted()[0].body, /Q-0030/);
    assert.equal(unsure.merged(), false);
  } finally {
    failed.cleanup();
    unsure.cleanup();
  }
});

test("project PRs: approved but left for the author to merge", async () => {
  const s = setup({ pr: { head: { sha: "abc123", ref: "feat/x", repo: { full_name: "o/project" } } }, files: ["backend/src/main/java/X.java"] });
  try {
    const text = await s.reviewer.review("project", 17, carol);
    assert.match(text, /The author merges it/);
    assert.equal(s.posted()[0].event, "APPROVE");
    assert.equal(s.merged(), false);
    assert.match(s.ran[0].args.join(" "), /Project PR: look for real bugs/);
  } finally {
    s.cleanup();
  }
});

test("when GitHub refuses the approval (token is the author's account), Unitas posts it as a comment", async () => {
  const s = setup({ approveStatus: 422 });
  try {
    assert.match(await s.reviewer.review("brain", 37, carol), /posted as a comment/);
    assert.deepEqual(s.posted().map((p) => p.event), ["APPROVE", "COMMENT"]);
  } finally {
    s.cleanup();
  }
});

test("@Unitas review 37 in Discord runs a review for the person asking", async () => {
  const root = mkdtempSync(join(tmpdir(), "unitas-brain-"));
  mkdirSync(join(root, "brain", "people"), { recursive: true });
  writeFileSync(join(root, "brain", "people", "carol.md"), "---\nid: carol\nname: Carol\ndiscord: carol_dc\nupdated: 2026-12-06\n---\n# Carol\n");
  const sent: string[] = [];
  const reviews: string[] = [];
  const rest = { send: async (_c: string, text: string) => void sent.push(text), typing: async () => undefined } as never;
  const asker = { ask: async () => ({ ok: true, text: "answer" }), reset: () => true } as never;
  const reviewer = { review: async (key: string | null, n: number, a: { name: string }) => (reviews.push(`${key} ${n} for ${a.name}`), "✅ Approved and merged brain PR #37"), listOpen: async () => "open list" };
  const bot = new Bot({ cfg: { guildId: "G1", appId: "A1", extraAllow: [], historyLimit: 40 } as never, rest, asker, brainDir: root, reviewer });
  try {
    await bot.onEvent("READY", { user: { id: "BOT" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "1", channel_id: "C", guild_id: "G1", author: { id: "u2", username: "carol_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> review 37" });
    assert.deepEqual(reviews, ["null 37 for Carol"]);
    assert.match(sent.at(-1)!, /Approved and merged/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("anyone in the server can ask for a review, people page or not", async () => {
  const s = setup();
  try {
    assert.match(await s.reviewer.review("brain", 37, { brainId: "", name: "Bob" }), /Approved and merged/);
    assert.match(s.posted()[0].body, /^Approved by Unitas for Bob:/);
  } finally {
    s.cleanup();
  }
});

test("the file list fails closed: a failed call or a short list means no approval", async () => {
  const failed = setup({ filesFail: true });
  const short = setup({ pr: { changed_files: 5 } });
  try {
    await failed.reviewer.review("brain", 37, carol);
    assert.equal(failed.posted()[0].event, "COMMENT");
    assert.match(failed.posted()[0].body, /full list of changed files/);
    assert.equal(failed.merged(), false);
    await short.reviewer.review("brain", 37, carol);
    assert.equal(short.posted()[0].event, "COMMENT", "1 file listed but GitHub counts 5");
    assert.equal(short.merged(), false);
  } finally {
    failed.cleanup();
    short.cleanup();
  }
});

test("a protected file on the second page of a big PR is still found", async () => {
  const files = [...Array.from({ length: 120 }, (_, i) => `brain/library/data/f${i}.csv`), "hub/src/review.ts"];
  const s = setup({ files });
  try {
    await s.reviewer.review("brain", 37, carol);
    assert.ok(s.calls.some((c) => c.path.includes("/files") && c.path.includes("page=2")), "it read page 2");
    assert.equal(s.posted()[0].event, "COMMENT");
    assert.match(s.posted()[0].body, /hub\/src\/review\.ts/);
  } finally {
    s.cleanup();
  }
});

test("a branch named after someone else doesn't hide whose change it is", async () => {
  // Carol pushes his own commit on a branch called erin/…: a brain PR gets signed as his own, a project PR is refused.
  const commits = [{ author: { login: "carol-gh" }, commit: { message: "erin: looks like Erin's\n\nBrain-Agent: carol" }, parents: [{ sha: "p1" }] }];
  const s = setup({ commits });
  const p = setup({ commits, pr: { head: { sha: "abc123", ref: "erin/x", repo: { full_name: "o/project" } } }, files: ["backend/X.java"] });
  try {
    await s.reviewer.review("brain", 37, carol);
    assert.match(s.posted()[0].body, /^Approved by Unitas, asked by the author Carol:/);
    assert.match(await p.reviewer.review("project", 17, carol), /your own change/);
    assert.equal(p.posted().length, 0);
    p.cleanup();
  } finally {
    s.cleanup();
  }
});

test("unreadable commits: no review at all (fail closed)", async () => {
  const s = setup({ commits: null });
  try {
    assert.match(await s.reviewer.review("brain", 37, carol), /couldn't read the commits/);
    assert.equal(s.ran.length, 0);
    assert.equal(s.posted().length, 0);
  } finally {
    s.cleanup();
  }
});

test("a reviewer's refresh merge of main doesn't make the PR theirs", async () => {
  const s = setup({
    commits: [
      { author: { login: "erin-gh" }, commit: { message: "erin: checkout page\n\nBrain-Agent: erin" }, parents: [{ sha: "p1" }] },
      { author: { login: "carol-gh" }, commit: { message: "Merge main into erin/checkout-page: kept both sides' History lines\n\nBrain-Agent: carol" }, parents: [{ sha: "a" }, { sha: "b" }] },
    ],
  });
  try {
    assert.match(await s.reviewer.review("brain", 37, carol), /Approved and merged/);
  } finally {
    s.cleanup();
  }
});

// ---------- which repo a number means, and what is open (brain PR #n and project PR #n are different PRs) ----------

test("list requests and PR questions from a Discord message", () => {
  for (const t of ["open prs", "PRs?", "pull requests", "show open reviews", "what needs review?", "what's open"]) assert.ok(parseListRequest(t), t);
  for (const t of ["review 30", "what is the size chart rule", "prs for the client are due when"]) assert.ok(!parseListRequest(t), t);
  for (const t of ["is #30 merged?", "who reviewed the rules PR", "what was approved today", "any open pull requests?"]) assert.ok(asksAboutPrs(t), t);
  for (const t of ["how does SessionGuard work", "explain Flyway"]) assert.ok(!asksAboutPrs(t), t);
});

test("review state counts the latest approval or change request per person, and Unitas's signature names whom she reviewed for", () => {
  const nameOf = (l: string) => ({ "erin-gh": "Erin", "alice-gh": "Alice" } as Record<string, string>)[l] ?? l;
  const s = reviewState([
    { user: { login: "erin-gh" }, state: "CHANGES_REQUESTED" },
    { user: { login: "erin-gh" }, state: "APPROVED" },
    { user: { login: "alice-gh" }, state: "COMMENTED", body: "nit" },
    { user: { login: "unitas-bot-gh" }, state: "APPROVED", body: "Approved by Unitas for Carol: checked." },
  ], nameOf);
  assert.deepEqual(s, { approved: ["Erin", "Unitas for Carol"], changes: [] });
});

test("the open-PR list names the repo, the author and what is still missing", () => {
  const text = formatOpenPrs([
    { key: "project", number: 30, title: "fix: rule gaps", author: "Alice", draft: false, approved: [], changes: [] },
    { key: "brain", number: 46, title: "tools: project cards", author: "Alice", draft: false, approved: ["Erin"], changes: [] },
    { key: "project", number: 31, title: "ci: discord", author: "Alice", draft: false, approved: [], changes: ["Erin"] },
  ]);
  assert.match(text, /\*\*Brain\*\*\n• #46 tools: project cards · Alice · ✅ approved by Erin, not merged yet/);
  assert.match(text, /\*\*Project\*\*\n• #30 fix: rule gaps · Alice · 🟡 waiting for a review\n• #31 ci: discord · Alice · 🟠 changes requested by Erin/);
  assert.match(formatOpenPrs([], ["brain"]), /Brain\*\*\n• ⚠ GitHub didn't answer[\s\S]*Project[^\n]*\n• none/);
});

/** A GitHub fake with a separate PR list per repo. */
function twoRepos(brain: Partial<PullRequest>[], project: Partial<PullRequest>[], down?: "o/unitas" | "o/project") {
  const repos: Record<string, Partial<PullRequest>[]> = { "o/unitas": brain, "o/project": project };
  const full = (p: Partial<PullRequest>): PullRequest => ({
    number: 1, title: "t", body: "", state: "open", html_url: "https://github.com/x/pull/1", user: { login: "erin-gh" },
    head: { sha: "s", ref: "r", repo: null }, ...p,
  });
  const fetchFn = async (url: string) => {
    const path = url.replace("https://api.github.com", "");
    const json = (status: number, data: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(data) });
    const m = /^\/repos\/(o\/\w+)\/pulls(?:\/(\d+))?(\/reviews)?/.exec(path);
    if (!m) return json(404, {});
    if (m[1] === down) return json(502, { message: "Bad gateway" });
    const list = repos[m[1]].map(full);
    if (m[3]) return json(200, list.find((p) => p.number === Number(m[2]))?.number === 46 ? [{ user: { login: "erin-gh" }, state: "APPROVED" }] : []);
    if (m[2]) {
      const pr = list.find((p) => p.number === Number(m[2]));
      return pr ? json(200, pr) : json(404, { message: "Not Found" });
    }
    return json(200, list.filter((p) => p.state === "open"));
  };
  const reviewer = new Reviewer({
    token: "T", repos: { brain: "o/unitas", project: "o/project" }, dirs: { brain: "b", project: "p" }, refresh: async () => undefined,
    home: tmpdir(), claudePath: "claude", timeoutMs: 1000, perHour: 6, people: () => people, exclusive: (fn) => fn(),
    run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), git: async () => ({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }), fetch: fetchFn,
  });
  return reviewer;
}

const merged30 = { number: 30, title: "tools: auto-merge fix", state: "closed", merged: true, merged_at: "2026-12-04T10:00:00Z" };
const open30 = { number: 30, title: "fix: rule gaps", state: "open", user: { login: "alice-gh" } };

test("a bare number is never mixed up: both open → Unitas asks, neither open → she says what each one is", async () => {
  const both = twoRepos([{ ...open30, title: "brain thing" }], [open30]);
  const asked = await both.review(null, 30, erin);
  assert.match(asked, /Both repos have an open PR #30[\s\S]*brain PR #30 \(“brain thing”\), open[\s\S]*project PR #30 \(“fix: rule gaps”\), open[\s\S]*Which one\?/);
  const none = twoRepos([merged30], []);
  const said = await none.review(null, 30, erin);
  assert.match(said, /no open PR #30[\s\S]*brain PR #30 \(“tools: auto-merge fix”\), merged 2026-12-04[\s\S]*project PR #30: doesn't exist/);
  assert.doesNotMatch(said, /Approved|reviewed and merged/i);
});

test("an explicit repo whose PR is merged says exactly which PR and points to the open one with that number", async () => {
  const r = twoRepos([merged30], [open30]);
  const text = await r.review("brain", 30, erin);
  assert.match(text, /^Nothing to review: brain PR #30 \(“tools: auto-merge fix”\), merged 2026-12-04/);
  assert.match(text, /Did you mean project PR #30 \(“fix: rule gaps”\), open\? That one is still open: `\/review 30` with repo project/);
});

test("a bare number takes the repo where it's open (here the project; the asker's own project PR is then refused, as before)", async () => {
  const r = twoRepos([merged30], [open30]);
  // The fake has no commits endpoint, so the own-change check fails closed: what matters is that the project PR was picked.
  assert.match(await r.review(null, 30, { brainId: "alice", name: "Alice" }), /project PR #30/);
});

test("/prs lists the open PRs of both repos with their review state", async () => {
  const r = twoRepos([{ number: 46, title: "tools: project cards", user: { login: "alice-gh" } }, merged30], [open30]);
  const text = await r.listOpen();
  assert.match(text, /#46 tools: project cards · Alice · ✅ approved by Erin/);
  assert.match(text, /Project[^\n]*\n• #30 fix: rule gaps · Alice · 🟡 waiting for a review/);
  assert.doesNotMatch(text, /auto-merge fix/);
});

test("a question about PRs reaches Claude with the live list; other questions don't", async () => {
  const root = mkdtempSync(join(tmpdir(), "unitas-bot-"));
  mkdirSync(join(root, "brain", "people"), { recursive: true });
  const asked: string[] = [];
  const rest = { send: async () => undefined, typing: async () => undefined } as never;
  const asker = { ask: async (_c: string, _p: string, _w: string, q: string) => (asked.push(q), { ok: true, text: "a" }), reset: () => true } as never;
  const reviewer = { review: async () => "", listOpen: async () => "**Open pull requests** LIST" };
  const bot = new Bot({ cfg: { guildId: "G1", appId: "A1", extraAllow: [], historyLimit: 40 } as never, rest, asker, brainDir: root, reviewer });
  try {
    await bot.onEvent("READY", { user: { id: "BOT" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "1", channel_id: "C", guild_id: "G1", author: { id: "u2", username: "x" }, mentions: [{ id: "BOT" }], content: "<@BOT> is #30 merged yet?" });
    await bot.onEvent("MESSAGE_CREATE", { id: "2", channel_id: "C", guild_id: "G1", author: { id: "u2", username: "x" }, mentions: [{ id: "BOT" }], content: "<@BOT> how does SessionGuard work" });
    assert.match(asked[0], /^Live from GitHub[\s\S]*\*\*Open pull requests\*\* LIST[\s\S]*is #30 merged yet\?$/);
    assert.equal(asked[1], "how does SessionGuard work");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GitHub not answering is never reported as a missing PR (Erin's review of #49)", async () => {
  const r = twoRepos([merged30], [], "o/project");
  const text = await r.review(null, 30, erin);
  assert.match(text, /GitHub didn't answer for the project repo, so I can't tell which PR #30 you mean/);
  assert.doesNotMatch(text, /doesn't exist|no open PR/);
  // An explicit brain request still works, and the failed twin lookup just gives no hint.
  const explicit = await r.review("brain", 30, erin);
  assert.match(explicit, /^Nothing to review: brain PR #30/);
  assert.doesNotMatch(explicit, /Did you mean/);
});
