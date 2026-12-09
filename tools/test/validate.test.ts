import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, validateFile } from "../src/validate.ts";
import { parseFrontmatter } from "../src/frontmatter.ts";
import { loadConfig } from "../src/config.ts";

const { caps } = loadConfig();
const v = (path: string, content: string, old?: string | null) => validateFile(path, content, { caps, old }).map((i) => i.message);

test("classify: personal, shared, generated and invalid paths", () => {
  assert.deepEqual(classify("brain/people/dave.md"), { path: "brain/people/dave.md", kind: "person", owner: "dave" });
  assert.deepEqual(classify("brain\\journal\\2026-11\\erin.md"), { path: "brain/journal/2026-11/erin.md", kind: "journal", owner: "erin" });
  assert.equal(classify("brain/decisions/0032-use-sqlite.md").kind, "decision");
  assert.equal(classify("brain/topics/pipeline.md").kind, "topic");
  assert.equal(classify("brain/STATUS.md").kind, "status");
  assert.equal(classify("brain/journal/2026-13/dave.md").kind, null);
  assert.equal(classify("brain/notes.txt").kind, null);
  assert.equal(classify("brain/topics/Sub/x.md").kind, null);
});

test("frontmatter parser handles scalars, inline and block lists", () => {
  const { data, errors } = parseFrontmatter('---\nid: topic-x\ntitle: "A: b"\nowners: [alice, "dave"]\ncovers:\n  - "src/**"\n  - deploy/*\nlast_verified_commit: ""   # none yet\n---\nbody');
  assert.deepEqual(errors, []);
  assert.equal(data?.title, "A: b");
  assert.deepEqual(data?.owners, ["alice", "dave"]);
  assert.deepEqual(data?.covers, ["src/**", "deploy/*"]);
  assert.equal(data?.last_verified_commit, "");
});

const topic = (extra = "", history = "- 2026-11-27 · Alice's Claude · First version") => `---
id: topic-pipeline
title: Pipeline
owners: [alice]
covers: ["backend/**"]
last_verified_commit: 1e31303
last_verified_at: 2026-11-27
confidence: verified
updated_by: "Alice's Claude"
---
# Pipeline
- Rules live in Rules.java.${extra}

## History
${history}
`;

test("a well-formed topic passes", () => {
  assert.deepEqual(v("brain/topics/pipeline.md", topic()), []);
});

test("topic frontmatter problems are reported", () => {
  const bad = topic().replace("confidence: verified", "confidence: sure").replace("id: topic-pipeline", "id: pipeline");
  const msgs = v("brain/topics/pipeline.md", bad);
  assert.ok(msgs.some((m) => m.includes("confidence must be")));
  assert.ok(msgs.some((m) => m.includes('id should be "topic-pipeline"')));
  const noSha = topic().replace("last_verified_commit: 1e31303", 'last_verified_commit: ""');
  assert.ok(v("brain/topics/pipeline.md", noSha).some((m) => m.includes("must be a project commit SHA")));
});

test("changing a shared doc needs a new History line", () => {
  const old = topic();
  const changed = topic("\n- Retry once on bad JSON.");
  assert.ok(v("brain/topics/pipeline.md", changed, old).some((m) => m.includes("without adding a History line")));
  const signed = topic("\n- Retry once on bad JSON.", "- 2026-11-27 · Alice's Claude · First version\n- 2026-11-28 · Dave's Claude · Added the retry");
  assert.deepEqual(v("brain/topics/pipeline.md", signed, old), []);
});

test("shared docs without a History section fail", () => {
  assert.ok(v("brain/glossary.md", "# Glossary\n- x\n").some((m) => m.includes("## History")));
});

test("journals are append-only", () => {
  const old = "# Dave's journal, 2026-11\n\n### 2026-11-27 10:00 · Dave's Claude · handoff\n- Did: KPI sheet\n";
  assert.deepEqual(v("brain/journal/2026-11/dave.md", old + "\n### 2026-11-28 09:00 · Dave's Claude · session\n- Did: PESTL\n", old), []);
  assert.ok(v("brain/journal/2026-11/dave.md", old.replace("KPI sheet", "nothing"), old).some((m) => m.includes("append-only")));
  assert.ok(v("brain/journal/2026-11/dave.md", old + "### yesterday · Dave · stuff\n", old).some((m) => m.includes("journal entry headers")));
});

test("people pages: id must match the file, Recent is capped", () => {
  const page = (id: string, recent: number) =>
    `---\nid: ${id}\nname: Dave\narea: client contact\nupdated: 2026-11-27\n---\n# Dave\n\n## Recent\n${Array.from({ length: recent }, (_, i) => `- 2026-11-${String((i % 28) + 1).padStart(2, "0")} · Dave's Claude · item ${i}`).join("\n")}\n`;
  assert.deepEqual(v("brain/people/dave.md", page("dave", 30)), []);
  assert.ok(v("brain/people/dave.md", page("carol", 1)).some((m) => m.includes("doesn't match")));
  assert.ok(v("brain/people/dave.md", page("dave", 31)).some((m) => m.includes("over 30")));
});

test("people pages: avatar must be an https URL", () => {
  const page = (avatar: string) => `---\nid: dave\nname: Dave\narea: client contact\navatar: ${avatar}\nupdated: 2026-11-27\n---\n# Dave\n`;
  assert.deepEqual(v("brain/people/dave.md", page("https://example.com/dave.png")), []);
  assert.ok(v("brain/people/dave.md", page("http://example.com/dave.png")).some((m) => m.includes("avatar")));
  assert.ok(v("brain/people/dave.md", page("javascript:alert(1)")).some((m) => m.includes("avatar")));
});

test("size caps", () => {
  const big = "# Core\n" + "- x\n".repeat(caps.core) + "\n## History\n- 2026-11-27 · Alice's Claude · big\n";
  assert.ok(v("brain/CORE.md", big).some((m) => m.includes("over the cap")));
});

test("secrets in brain files are rejected with the line number", () => {
  const issues = validateFile("brain/glossary.md", `# G\n- key: ${"gh" + "p_"}${"x".repeat(36)}\n\n## History\n- 2026-11-27 · Alice's Claude · x\n`, { caps });
  assert.equal(issues[0]?.line, 2);
  assert.match(issues[0]?.message ?? "", /GitHub token/);
});

test("non-markdown and unknown paths are rejected", () => {
  assert.ok(v("brain/data.json", "{}").some((m) => m.includes("markdown")));
  assert.ok(v("brain/random.md", "# x").some((m) => m.includes("not an allowed brain path")));
  assert.ok(v("tools/x.md", "# x").some((m) => m.includes("only files under brain/")));
});

const card = (file = "returns.cleaned.csv", extra = "") => `---
id: lib-data-returns
title: "Returns (cleaned)"
file: "${file}"
type: data
date: "2026-10-30"
source: "The client"
sensitivity: confidential
cleaned: "dropped order-id and buyer comments"
added_by: "Alice's Claude"${extra}
---
# Returns (cleaned)

## History
- 2026-12-03 · Alice's Claude · Added
`;

test("classify: library index, cards and files", () => {
  assert.equal(classify("brain/library/INDEX.md").kind, "library-index");
  assert.equal(classify("brain/library/data/returns.cleaned.csv.card.md").kind, "library-card");
  assert.equal(classify("brain/library/data/returns.cleaned.csv").kind, "library-file");
  assert.equal(classify("brain/library/report/report.pdf").kind, "library-file");
  assert.equal(classify("brain/library/report/report.extract.txt").kind, "library-file");
  assert.equal(classify("brain/library/Report/x.pdf").kind, null, "uppercase names are refused");
  assert.equal(classify("brain/library/data/.env").kind, null);
  assert.equal(classify("brain/library/data/tool.exe").kind, null);
  assert.equal(classify("brain/library/data/dump.zip").kind, null);
});

test("library cards: required fields, own file name, sensitivity", () => {
  assert.deepEqual(v("brain/library/data/returns.cleaned.csv.card.md", card()), []);
  const wrongFile = v("brain/library/data/returns.cleaned.csv.card.md", card("other.csv"));
  assert.ok(wrongFile.some((m) => m.includes('"file" must be the file this card sits next to')));
  const missing = v("brain/library/data/returns.cleaned.csv.card.md", card().replace(/^cleaned: .*\n/m, ""));
  assert.ok(missing.some((m) => m.includes('missing "cleaned"')));
  const sens = v("brain/library/data/returns.cleaned.csv.card.md", card().replace("confidential", "secret"));
  assert.ok(sens.some((m) => m.includes("sensitivity must be one of")));
  const noHistory = v("brain/library/data/returns.cleaned.csv.card.md", card().replace(/## History[\s\S]*$/, ""));
  assert.ok(noHistory.some((m) => m.includes("History")));
});

test("library files: size cap, binary files skip the scan, text files are scanned", () => {
  const big = validateFile("brain/library/brand/deck.pptx", "", { caps, size: 120_000_000 }).map((i) => i.message);
  assert.ok(big.some((m) => m.includes("over the library limit")));
  assert.deepEqual(validateFile("brain/library/brand/deck.pptx", "", { caps, size: 13_000_000 }), []);
  assert.deepEqual(v("brain/library/data/returns.cleaned.csv", "sku,reason\nSKU1000001,APPAREL_TOO_LARGE\n"), [], "no History needed in data files");
  const personal = v("brain/library/data/returns.cleaned.csv", "sku,comment\nSKU1000001,write me at jane.doe@gmail.com\n");
  assert.ok(personal.some((m) => m.includes("email address")));
  const orderId = v("brain/library/data/returns.cleaned.csv", "order-id\n111-0000000-0000001\n");
  assert.ok(orderId.some((m) => m.includes("order ID")));
  assert.ok(v("brain/library/data/dump.zip", "").some((m) => m.includes("library files need lowercase names")));
});

test("the brain ID comes from TEAM_BRAIN_USER, else from the file setup writes", async () => {
  const { userId, writeSetup, notInitialised } = await import("../src/config.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const saved = { user: process.env.TEAM_BRAIN_USER, file: process.env.UNITAS_SETUP_FILE };
  try {
    process.env.UNITAS_SETUP_FILE = join(mkdtempSync(join(tmpdir(), "unitas-setup-")), "setup.json");
    delete process.env.TEAM_BRAIN_USER;
    assert.throws(() => userId(), /no brain ID on this machine/);
    writeSetup("erin", "/x/brain");
    assert.equal(userId(), "erin");
    process.env.TEAM_BRAIN_USER = "dave";
    assert.equal(userId(), "dave", "the variable wins");
  } finally {
    if (saved.user === undefined) delete process.env.TEAM_BRAIN_USER; else process.env.TEAM_BRAIN_USER = saved.user;
    if (saved.file === undefined) delete process.env.UNITAS_SETUP_FILE; else process.env.UNITAS_SETUP_FILE = saved.file;
  }
  assert.equal(notInitialised(loadConfig()), true, "the template ships with placeholders");
  assert.equal(notInitialised({ brainRepo: "acme/b", project: { name: "x", repo: "acme/shop", remotePattern: "shop", defaultBranch: "main" } }), false);
});
