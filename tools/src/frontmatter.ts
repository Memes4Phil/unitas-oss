// A small parser for the YAML subset brain files use in their frontmatter:
//   key: value            (bare, "double" or 'single' quoted scalar)
//   key: [a, "b", c]      (inline list)
//   key:                  (block list)
//     - a
// Anything else is reported as an error, so files stay simple and predictable.

export type FmValue = string | string[];
export type Frontmatter = Record<string, FmValue>;

export interface Parsed {
  data: Frontmatter | null; // null when the file has no frontmatter
  body: string;
  bodyStartLine: number; // 1-based line where the body starts
  errors: string[];
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/''/g, "'");
  }
  return s;
}

function splitInline(inner: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map(unquote).filter((v) => v !== "");
}

export function parseFrontmatter(text: string): Parsed {
  const src = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  if (lines[0] !== "---") return { data: null, body: src, bodyStartLine: 1, errors: [] };
  const end = lines.indexOf("---", 1);
  if (end === -1) return { data: null, body: src, bodyStartLine: 1, errors: ["frontmatter starts with --- but never ends"] };

  const data: Frontmatter = {};
  const errors: string[] = [];
  let listKey: string | null = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = /^\s+-\s*(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as string[]).push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!kv) {
      errors.push(`frontmatter line ${i + 1} is not "key: value": ${line.trim().slice(0, 60)}`);
      listKey = null;
      continue;
    }
    const [, key, rawValue = ""] = kv;
    // A trailing comment after a value ("value   # note") is allowed, outside quotes.
    const value = rawValue.replace(/\s+#\s.*$/, "").trim();
    if (key in data) errors.push(`frontmatter key "${key}" appears twice`);
    if (value === "") {
      data[key] = [];
      listKey = key;
    } else if (value.startsWith("[")) {
      if (!value.endsWith("]")) errors.push(`frontmatter list "${key}" must end with ]`);
      data[key] = splitInline(value.replace(/^\[/, "").replace(/\]$/, ""));
      listKey = null;
    } else {
      data[key] = unquote(value);
      listKey = null;
    }
  }
  const body = lines.slice(end + 1).join("\n");
  return { data, body, bodyStartLine: end + 2, errors };
}

export function str(fm: Frontmatter | null, key: string): string {
  const v = fm?.[key];
  return typeof v === "string" ? v : Array.isArray(v) ? v.join(", ") : "";
}

export function list(fm: Frontmatter | null, key: string): string[] {
  const v = fm?.[key];
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && v) return [v];
  return [];
}

function quoteIfNeeded(v: string): string {
  return /^[\w./@-][\w ./@()-]*$/.test(v) && !/^(true|false|null|yes|no)$/i.test(v) && !/:\s/.test(v)
    ? v
    : JSON.stringify(v);
}

export function serializeFrontmatter(fm: Frontmatter): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (Array.isArray(v)) lines.push(`${k}: [${v.map(quoteIfNeeded).join(", ")}]`);
    else lines.push(`${k}: ${quoteIfNeeded(v)}`);
  }
  lines.push("---");
  return lines.join("\n") + "\n";
}
