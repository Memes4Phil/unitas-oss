import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { checkLibrary, readForValidation } from "../src/library.ts";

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
