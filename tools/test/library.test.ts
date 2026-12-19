import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { checkLibrary, readForValidation } from "../src/library.ts";
import { search } from "../src/search.ts";

function brain(files: Record<string, string | Buffer>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "unitas-lib-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

const card = (file: string, extract = "") => `---\nid: lib-x\ntitle: X\nfile: ${file}\n${extract ? `extract: ${extract}\n` : ""}type: report\ndate: "2026-11-16"\nsource: Carol\nsensitivity: team\ncleaned: nothing removed\nadded_by: "Alice's Claude"\n---\n# X\n\n## History\n- 2026-12-03 · Alice's Claude · Added\n`;

test("a complete library passes", () => {
  const b = brain({
    "brain/library/INDEX.md": "# Library\n\n## History\n- 2026-12-03 · Alice's Claude · First\n",
    "brain/library/report/report.pdf": Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]),
    "brain/library/report/report.pdf.card.md": card("report.pdf", "report.extract.txt"),
    "brain/library/report/report.extract.txt": "## Page 1\nhello\n",
  });
  try {
    assert.deepEqual(checkLibrary(b.root), []);
  } finally { b.done(); }
});

test("files without cards, cards without files and stray extracts are reported", () => {
  const b = brain({
    "brain/library/data/a.csv": "x\n1\n",
    "brain/library/data/gone.csv.card.md": card("gone.csv"),
    "brain/library/report/r.pdf": "pdf",
    "brain/library/report/r.pdf.card.md": card("r.pdf", "r.extract.txt"),
    "brain/library/report/old.extract.txt": "text",
  });
  try {
    const msgs = checkLibrary(b.root).map((i) => `${i.path}: ${i.message}`);
    assert.ok(msgs.some((m) => m.startsWith("brain/library/data/a.csv:") && m.includes("without a card")));
    assert.ok(msgs.some((m) => m.startsWith("brain/library/data/gone.csv.card.md:") && m.includes("isn't there")));
    assert.ok(msgs.some((m) => m.startsWith("brain/library/report/r.pdf.card.md:") && m.includes('"r.extract.txt"')));
    assert.ok(msgs.some((m) => m.startsWith("brain/library/report/old.extract.txt:") && m.includes("no card names")));
  } finally { b.done(); }
});

test("binary library files are not read as text, but their size is known", () => {
  const b = brain({ "brain/library/brand/deck.pptx": Buffer.alloc(2048, 7), "brain/library/data/a.csv": "x\r\n1\r\n" });
  try {
    assert.deepEqual(readForValidation(b.root, "brain/library/brand/deck.pptx"), { content: "", size: 2048 });
    assert.deepEqual(readForValidation(b.root, "brain/library/data/a.csv"), { content: "x\n1\n", size: 6 });
  } finally { b.done(); }
});

// `search --by <id>`: that person's own files, and what their agent signed elsewhere. Teams mix agents,
// so the signature is "<Name>'s <agent>" with any agent's name.
test("search --by finds what a person's agent signed, whichever agent that is", () => {
  const page = (id: string, name: string, recent = "") => `---\nid: ${id}\nname: ${name}\narea: x\nupdated: 2026-12-01\n---\n# ${name}\n\n## Recent\n${recent}`;
  const b = brain({
    "brain/people/alice.md": page("alice", "Alice", "- 2026-12-01 · Alice's Codex · retry budget for the importer\n"),
    "brain/people/bob.md": page("bob", "Bob", "- 2026-12-01 · Bob's Claude · asked Alice's team about the retry budget\n"),
    "brain/glossary.md": "# Glossary\n- **retry budget**: how often the importer tries again.\n\n## History\n- 2026-12-02 · Alice's Codex · Added retry budget\n",
    "brain/open-questions.md":
      "# Open questions\n\n### Q-0001 · Is the retry budget per file?\n- Asked: 2026-12-02 · Alice's Gemini CLI\n- Status: open\n\n### Q-0002 · Who owns the retry budget?\n- Asked: 2026-12-02 · Bob's Claude\n- Status: open\n\n## History\n- 2026-12-02 · Bob's Claude · Q-0002\n",
    "brain/topics/importer.md":
      `---\nid: topic-importer\ntitle: "Importer and its retry budget"\nowners: [bob]\ncovers: []\nlast_verified_commit: ""\nlast_verified_at: 2026-12-01\nconfidence: unverified\nupdated_by: "Alice's Codex"\n---\n# Importer\n\n## Gotchas\n- The retry budget is three.\n\n## Review\nApproved by Alice's agent: retry budget checked.\n\n## Notes\nThe retry budget came up before (Alice's Claude, 2026-11-20).\n\n## Background\nThe first retry budget was found by Alice's team, by Alice's count in March.\n\n## History\n- 2026-12-01 · Bob's Claude · Started the retry budget notes\n`,
    // A continuation journal is still Alice's own file.
    "brain/journal/2026-12/alice.2.md": "# Alice's journal, 2026-12 (2)\n\n### 2026-12-03 09:00 · Alice's Codex · handoff\n- Did: raised the retry budget\n",
    "brain/journal/2026-12/bob.md": "# Bob's journal, 2026-12\n\n### 2026-12-03 10:00 · Bob's Claude · handoff\n- Did: a retry budget chat, nearby Alice's desk\n",
  });
  try {
    const found = (by: string) => search(b.root, "retry budget", { by, limit: 50 }).map((h) => `${h.path} · ${h.heading}`).sort();
    assert.deepEqual(found("alice"), [
      "brain/glossary.md · History",
      "brain/journal/2026-12/alice.2.md · 2026-12-03 09:00 · Alice's Codex · handoff",
      "brain/open-questions.md · Q-0001 · Is the retry budget per file?",
      "brain/people/alice.md · Recent",
      "brain/topics/importer.md · ---", // the frontmatter: updated_by
      "brain/topics/importer.md · Notes",
      "brain/topics/importer.md · Review",
    ]);
    assert.deepEqual(found("bob"), [
      "brain/journal/2026-12/bob.md · 2026-12-03 10:00 · Bob's Claude · handoff",
      "brain/open-questions.md · Q-0002 · Who owns the retry budget?",
      "brain/people/bob.md · Recent",
      "brain/topics/importer.md · History",
    ]);
  } finally { b.done(); }
});
