// Validation of brain files: allowed paths, frontmatter, size caps, History sections,
// append-only journals, library cards and the secret scan. Used by brain-save and by CI.
import { parseFrontmatter, str, list } from "./frontmatter.ts";
import { scan } from "./scan.ts";
import { ledgerIssues } from "./decisions.ts";
import { inboxIssues } from "./headsups.ts";
import type { Caps } from "./config.ts";

export type Kind =
  | "core" | "status" | "stale" | "readme" | "glossary" | "open-questions"
  | "person" | "journal" | "decision" | "topic" | "keep"
  | "library-index" | "library-card" | "library-file" | "decision-numbers" | "inbox";

export interface Classified {
  path: string;
  kind: Kind | null;
  owner?: string; // brain ID, for people pages and journals
}

export interface Issue {
  path: string;
  line?: number;
  message: string;
}

const ID = "[a-z][a-z0-9-]{0,30}";
const ROOT_FILES: Record<string, Kind> = {
  "brain/CORE.md": "core",
  "brain/STATUS.md": "status",
  "brain/STALE.md": "stale",
  "brain/README.md": "readme",
  "brain/glossary.md": "glossary",
  "brain/open-questions.md": "open-questions",
  "brain/decisions/numbers.md": "decision-numbers",
};
/** Shared docs that need a History section. Library files are shared too, but have no History of their own: their card has it. */
export const SHARED_KINDS: Kind[] = ["core", "readme", "glossary", "open-questions", "decision", "topic", "library-index", "library-card"];

// The library (brain/library/): project files and cleaned data. Every file has a card next to it,
// "<file>.card.md"; PDFs and decks may have a text extract, "<name>.extract.txt", named in the card.
export const LIBRARY_TEXT_TYPES = ["md", "txt", "csv", "tsv", "json", "html"];
export const LIBRARY_BINARY_TYPES = ["pdf", "docx", "pptx", "xlsx", "xls", "png", "jpg", "jpeg", "webp"];
const LIBRARY_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const SENSITIVITY = ["public", "team", "confidential"];
const CARD_FIELDS = ["id", "title", "file", "type", "date", "source", "sensitivity", "cleaned", "added_by"];

function extension(path: string): string {
  const m = /\.([a-z0-9]+)$/.exec(path);
  return m ? m[1] : "";
}

/** Library files whose content can't be read as text (and so can't be scanned). */
export function isBinaryLibraryFile(path: string): boolean {
  return classify(path).kind === "library-file" && LIBRARY_BINARY_TYPES.includes(extension(path));
}

export function classify(path: string): Classified {
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (ROOT_FILES[p]) return { path: p, kind: ROOT_FILES[p] };
  if (/^brain\/(?:[^/]+\/)*\.gitkeep$/.test(p)) return { path: p, kind: "keep" };
  let m = new RegExp(`^brain/people/(${ID})\\.md$`).exec(p);
  if (m) return { path: p, kind: "person", owner: m[1] };
  m = new RegExp(`^brain/inbox/(${ID})\\.md$`).exec(p);
  if (m) return { path: p, kind: "inbox", owner: m[1] };
  m = new RegExp(`^brain/journal/\\d{4}-(?:0[1-9]|1[0-2])/(${ID})\\.md$`).exec(p);
  if (m) return { path: p, kind: "journal", owner: m[1] };
  if (/^brain\/decisions\/\d{4}-[a-z0-9][a-z0-9-]*\.md$/.test(p)) return { path: p, kind: "decision" };
  if (/^brain\/topics\/[a-z0-9][a-z0-9-]*\.md$/.test(p)) return { path: p, kind: "topic" };
  if (p === "brain/library/INDEX.md") return { path: p, kind: "library-index" };
  if (p.startsWith("brain/library/") && p.slice("brain/library/".length).split("/").every((s) => LIBRARY_NAME.test(s))) {
    if (p.endsWith(".card.md")) return { path: p, kind: "library-card" };
    if ([...LIBRARY_TEXT_TYPES, ...LIBRARY_BINARY_TYPES].includes(extension(p))) return { path: p, kind: "library-file" };
  }
  return { path: p, kind: null };
}

/** STATUS.md and STALE.md are written by tools and the Actions, never by hand. */
export function isGenerated(c: Classified): boolean {
  return c.kind === "status" || c.kind === "stale";
}

/** The decision-number ledger: written only by the decision-number command, straight to main. */
export function isLedger(c: Classified): boolean {
  return c.kind === "decision-numbers";
}

/** Written only by tools, straight to main and append-only: the decision ledger and the heads-up inboxes. */
export function isDirectToMain(c: Classified): boolean {
  return c.kind === "decision-numbers" || c.kind === "inbox";
}

export function isPersonal(c: Classified): boolean {
  return c.kind === "person" || c.kind === "journal";
}

const HISTORY_LINE = /^- \d{4}-\d{2}-\d{2} · [^·]+ · .+$/;
export const JOURNAL_HEADER = /^### (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · ([^·]+?) · (handoff|session|correction|note|decision)\s*$/;
const CONFIDENCE = ["verified", "believed", "unverified"];

function normalize(s: string): string {
  return s.replace(/^﻿/, "").replace(/\r\n/g, "\n");
}

function historyLines(body: string): { found: boolean; lines: string[]; startLine: number } {
  const lines = body.split("\n");
  const idx = lines.findIndex((l) => /^## History\s*$/.test(l));
  if (idx === -1) return { found: false, lines: [], startLine: 0 };
  const out: string[] = [];
  for (let i = idx + 1; i < lines.length && !/^#{1,2} /.test(lines[i]); i++) if (lines[i].trim()) out.push(lines[i]);
  return { found: true, lines: out, startLine: idx + 1 };
}

function sectionBullets(body: string, heading: string): number {
  const lines = body.split("\n");
  const idx = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (idx === -1) return 0;
  let n = 0;
  for (let i = idx + 1; i < lines.length && !/^## /.test(lines[i]); i++) if (/^- /.test(lines[i])) n++;
  return n;
}

function capFor(kind: Kind, caps: Caps): number {
  switch (kind) {
    case "core": return caps.core;
    case "topic": return caps.topic;
    case "decision": return caps.decision;
    case "person": return caps.person;
    case "glossary": return caps.glossary;
    case "open-questions": return caps.openQuestions;
    case "readme": return caps.readme;
    case "journal": return caps.journal;
    case "library-card": return caps.libraryCard ?? 4000;
    case "library-index": return caps.libraryIndex ?? 30000;
    default: return Infinity;
  }
}

export interface ValidateOptions {
  caps: Caps;
  /** The file's previous content (from HEAD or the PR base), or null when it is new. */
  old?: string | null;
  /** Size in bytes on disk; library files are checked against caps.libraryFileBytes. */
  size?: number;
}

export function validateFile(path: string, content: string, opts: ValidateOptions): Issue[] {
  const c = classify(path);
  const issues: Issue[] = [];
  const add = (message: string, line?: number) => issues.push({ path: c.path, line, message });

  if (!c.path.startsWith("brain/")) return [{ path: c.path, message: "only files under brain/ are brain content" }];
  if (c.kind === null) {
    add(
      c.path.startsWith("brain/library/")
        ? `library files need lowercase names (a-z, 0-9, ".", "_", "-") and one of these types: ${[...LIBRARY_TEXT_TYPES, ...LIBRARY_BINARY_TYPES].join(", ")}`
        : c.path.endsWith(".md")
          ? "not an allowed brain path (see brain/README.md: people/<id>.md, journal/YYYY-MM/<id>.md, decisions/NNNN-title.md, topics/<area>.md, library/)"
          : "brain files must be markdown (.md), except in library/",
    );
    return issues;
  }
  if (c.kind === "keep") return issues;

  if (c.kind === "inbox") {
    const text = normalize(content);
    for (const f of scan(text)) add(`looks like a ${f.reason} (${f.excerpt}); remove it. Secrets and personal or confidential data never go into the brain`, f.line);
    if (text.length > (opts.caps.inbox ?? 30000)) add(`${text.length} characters, over the inbox cap of ${opts.caps.inbox ?? 30000}`);
    for (const m of inboxIssues(text, opts.old)) add(m);
    return issues;
  }

  if (c.kind === "decision-numbers") {
    const text = normalize(content);
    for (const f of scan(text)) add(`looks like a ${f.reason} (${f.excerpt}); remove it`, f.line);
    for (const m of ledgerIssues(text, opts.old)) add(m);
    return issues;
  }

  if (c.kind === "library-file") {
    const max = opts.caps.libraryFileBytes ?? 95_000_000;
    if (opts.size !== undefined && opts.size > max)
      add(`${(opts.size / 1e6).toFixed(1)} MB, over the library limit of ${(max / 1e6).toFixed(0)} MB per file (GitHub refuses files over 100 MB); shrink or split it`);
    // Binary files can't be scanned: their card says what is inside and what was removed.
    if (!isBinaryLibraryFile(c.path))
      for (const f of scan(normalize(content))) add(`looks like a ${f.reason} (${f.excerpt}); remove it. The library only takes cleaned files: no secrets or personal data`, f.line);
    return issues;
  }

  const text = normalize(content);
  for (const f of scan(text)) add(`looks like a ${f.reason} (${f.excerpt}); remove it. Secrets and personal or confidential data never go into the brain`, f.line);

  const cap = capFor(c.kind, opts.caps);
  if (text.length > cap) add(`${text.length} characters, over the cap of ${cap} for this kind of file; split it or move detail into a topic`);

  const { data: fm, body, bodyStartLine, errors } = parseFrontmatter(text);
  for (const e of errors) add(e);

  if (c.kind === "person") {
    if (!fm) add("people pages need frontmatter (id, name, area, focus, updated)");
    else {
      for (const k of ["id", "name", "area", "updated"]) if (!str(fm, k)) add(`frontmatter is missing "${k}"`);
      if (str(fm, "id") && str(fm, "id") !== c.owner) add(`frontmatter id "${str(fm, "id")}" doesn't match the file name "${c.owner}"`);
      const avatar = str(fm, "avatar");
      if (avatar && !/^https:\/\/[^\s"'<>]+$/.test(avatar)) add(`frontmatter "avatar" must be a public https image URL`);
    }
    const recent = sectionBullets(body, "Recent");
    if (recent > opts.caps.personRecent) add(`${recent} entries under "## Recent", over ${opts.caps.personRecent}; move the oldest into your journal`);
  }

  if (c.kind === "topic" || c.kind === "decision") {
    if (!fm) add(`${c.kind} files need frontmatter (see brain/README.md)`);
    else {
      const required = ["id", "title", "owners", "covers", "last_verified_commit", "last_verified_at", "confidence", "updated_by"];
      if (c.kind === "decision") required.push("status");
      for (const k of required) if (!(k in fm)) add(`frontmatter is missing "${k}"`);
      const conf = str(fm, "confidence");
      if (conf && !CONFIDENCE.includes(conf)) add(`confidence must be one of ${CONFIDENCE.join(", ")}, not "${conf}"`);
      const sha = str(fm, "last_verified_commit");
      if (conf && conf !== "unverified" && !/^[0-9a-f]{7,40}$/.test(sha)) add("last_verified_commit must be a project commit SHA when confidence is verified or believed");
      if (sha && !/^[0-9a-f]{7,40}$/.test(sha)) add(`last_verified_commit "${sha}" is not a commit SHA`);
      const at = str(fm, "last_verified_at");
      if (at && !/^\d{4}-\d{2}-\d{2}$/.test(at)) add(`last_verified_at must be YYYY-MM-DD, not "${at}"`);
      if (c.kind === "decision") {
        const status = str(fm, "status");
        if (status && !/^(?:active|proposed|superseded-by \d{4})$/.test(status)) add(`status must be "active", "proposed" or "superseded-by NNNN", not "${status}"`);
        const num = /decisions\/(\d{4})-/.exec(c.path)?.[1];
        if (str(fm, "id") && str(fm, "id") !== `decision-${num}`) add(`id should be "decision-${num}"`);
      } else {
        const slug = /topics\/(.+)\.md$/.exec(c.path)?.[1];
        if (str(fm, "id") && str(fm, "id") !== `topic-${slug}`) add(`id should be "topic-${slug}"`);
      }
      if (!list(fm, "owners").length) add("owners must name at least one brain ID");
    }
  }

  if (c.kind === "library-card") {
    if (!fm) add("library cards need frontmatter (see brain/library/INDEX.md)");
    else {
      for (const k of CARD_FIELDS) if (!str(fm, k)) add(`frontmatter is missing "${k}"`);
      const file = str(fm, "file");
      const own = c.path.slice(c.path.lastIndexOf("/") + 1).replace(/\.card\.md$/, "");
      if (file && file !== own) add(`"file" must be the file this card sits next to ("${own}"), not "${file}"`);
      const sens = str(fm, "sensitivity");
      if (sens && !SENSITIVITY.includes(sens)) add(`sensitivity must be one of ${SENSITIVITY.join(", ")}, not "${sens}"`);
      const extract = str(fm, "extract");
      if (extract && !/^[a-z0-9][a-z0-9._-]*\.extract\.txt$/.test(extract)) add(`"extract" must be a file name ending in .extract.txt, not "${extract}"`);
    }
  }

  if (SHARED_KINDS.includes(c.kind)) {
    const h = historyLines(body);
    if (!h.found) add('shared docs need a "## History" section at the bottom (- YYYY-MM-DD · who · what)');
    else {
      h.lines.forEach((l, i) => {
        if (!HISTORY_LINE.test(l)) add(`History lines look like "- 2026-11-27 · Alice's Claude · what changed", not: ${l.slice(0, 60)}`, bodyStartLine + h.startLine + i);
      });
      if (opts.old != null && normalize(opts.old) !== text) {
        const before = historyLines(parseFrontmatter(normalize(opts.old)).body).lines.length;
        if (h.lines.length <= before) add("you changed a shared doc without adding a History line (who, when, what)");
      }
    }
  }

  if (c.kind === "journal") {
    if (opts.old != null) {
      const before = normalize(opts.old).trimEnd();
      if (!text.startsWith(before)) add("journals are append-only: add new entries at the end and don't change or remove old ones");
    }
    text.split("\n").forEach((l, i) => {
      if (l.startsWith("### ") && !JOURNAL_HEADER.test(l)) add(`journal entry headers look like "### 2026-11-27 14:05 · Alice's Claude · handoff", not: ${l.slice(0, 60)}`, i + 1);
    });
  }

  return issues;
}

export function formatIssues(issues: Issue[]): string {
  return issues.map((i) => `  ✗ ${i.path}${i.line ? `:${i.line}` : ""}: ${i.message}`).join("\n");
}
