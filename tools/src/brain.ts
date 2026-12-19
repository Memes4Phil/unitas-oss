// Reading the brain: people pages, journal entries, and a file walker.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseFrontmatter, str, list } from "./frontmatter.ts";
import { JOURNAL_HEADER, journalFile } from "./validate.ts";

export interface Person {
  id: string;
  name: string;
  discord: string;
  github: string;
  avatar: string; // optional https image URL for this person's agent in the Discord feed
  area: string;
  focus: string;
  claims: string[];
  blockers: string[];
  updated: string;
  body: string;
}

export interface JournalEntry {
  person: string; // brain ID (from the file name; "sam.2.md" is still sam)
  stamp: string; // "YYYY-MM-DD HH:MM"
  author: string; // "Alice's Claude" or a human name
  type: string;
  body: string; // text under the header, trimmed
  path: string;
}

export function walk(dir: string, root: string = dir): string[] {
  let out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === ".git" || name === "node_modules") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out = out.concat(walk(full, root));
    else out.push(relative(root, full).replace(/\\/g, "/"));
  }
  return out.sort();
}

export function read(root: string, rel: string): string {
  try {
    return readFileSync(join(root, rel), "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
  } catch {
    return "";
  }
}

export function loadPeople(root: string): Person[] {
  const people: Person[] = [];
  for (const rel of walk(join(root, "brain", "people"))) {
    if (!rel.endsWith(".md")) continue;
    const { data, body } = parseFrontmatter(read(join(root, "brain", "people"), rel));
    const id = rel.replace(/\.md$/, "");
    people.push({
      id,
      name: str(data, "name") || id,
      discord: str(data, "discord"),
      github: str(data, "github"),
      avatar: str(data, "avatar"),
      area: str(data, "area"),
      focus: str(data, "focus"),
      claims: list(data, "claims"),
      blockers: list(data, "blockers"),
      updated: str(data, "updated"),
      body,
    });
  }
  return people;
}

export function displayName(people: Person[], id: string): string {
  return people.find((p) => p.id === id)?.name ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/**
 * How generated text names a person's coding agent: "Alice's agent". Teams mix agents, and the tools
 * can't know which one wrote an entry; the entries themselves are signed with the real name
 * ("Alice's Claude", "Bob's Codex").
 */
export function agentName(people: Person[], id: string): string {
  return `${displayName(people, id)}'s agent`;
}

export function parseJournal(text: string, person: string, path: string): JournalEntry[] {
  const entries: JournalEntry[] = [];
  let cur: JournalEntry | null = null;
  for (const line of text.split("\n")) {
    const m = JOURNAL_HEADER.exec(line);
    if (m) {
      if (cur) entries.push(cur);
      cur = { person, stamp: `${m[1]} ${m[2]}`, author: m[3].trim(), type: m[4], body: "", path };
    } else if (cur) {
      cur.body += line + "\n";
    }
  }
  if (cur) entries.push(cur);
  for (const e of entries) e.body = e.body.trim();
  return entries;
}

/**
 * All journal entries, oldest first. `months` limits how many YYYY-MM folders (newest) are read.
 * A month that outgrew one file continues in `<id>.2.md`, `<id>.3.md`, ...: the parts are read in
 * that order (so entries with the same minute keep the order they were written in) and all belong
 * to `<id>`.
 */
export function loadJournal(root: string, months = 3): JournalEntry[] {
  const base = join(root, "brain", "journal");
  let folders: string[] = [];
  try {
    folders = readdirSync(base).filter((f) => /^\d{4}-\d{2}$/.test(f)).sort().slice(-months);
  } catch {
    return [];
  }
  const all: JournalEntry[] = [];
  for (const folder of folders) {
    const files: { rel: string; owner: string; part: number }[] = [];
    for (const file of walk(join(base, folder))) {
      const rel = `brain/journal/${folder}/${file}`;
      const j = journalFile(rel);
      if (j) files.push({ rel, owner: j.owner, part: j.part });
    }
    // By person, then part 1, 2, ... 10 (file names alone would put "sam.10.md" before "sam.2.md").
    files.sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : a.part - b.part));
    for (const f of files) all.push(...parseJournal(read(root, f.rel), f.owner, f.rel));
  }
  return all.sort((a, b) => a.stamp.localeCompare(b.stamp));
}

/** Markdown table of who is on what, from the people pages. */
export function statusTable(people: Person[]): string {
  const cell = (s: string) => (s || "–").replace(/\|/g, "/").replace(/\n/g, " ");
  const rows = people.map((p) => `| ${cell(p.name)} | ${cell(p.focus)} | ${cell(p.claims.join(", "))} | ${cell(p.blockers.join("; "))} | ${cell(p.updated)} |`);
  const lines = ["| Who | Working on | Claims | Blockers | Updated |", "|---|---|---|---|---|", ...rows];
  const conflicts = claimConflicts(people);
  if (conflicts.length) lines.push("", ...conflicts.map((c) => `⚠ ${c}`));
  return lines.join("\n");
}

export function claimConflicts(people: Person[]): string[] {
  const byArea = new Map<string, string[]>();
  for (const p of people) for (const c of p.claims) {
    const key = c.trim().toLowerCase();
    if (!key) continue;
    byArea.set(key, [...(byArea.get(key) ?? []), p.name]);
  }
  return [...byArea.entries()].filter(([, who]) => who.length > 1).map(([area, who]) => `"${area}" is claimed by ${who.join(" and ")}`);
}

export function statusFile(people: Person[]): string {
  return [
    "<!-- Generated by tools/src/cli.ts status from the people pages. Don't edit by hand: change your people page instead. -->",
    "# Status",
    "",
    statusTable(people),
    "",
  ].join("\n");
}
