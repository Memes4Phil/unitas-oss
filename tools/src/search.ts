// Plain text search over the brain. No index, no dependencies: the brain is small.
// The library is searched through its cards, INDEX.md, markdown files and text extracts; data files are not.
import { walk, read, loadPeople, displayName } from "./brain.ts";
import { classify, type Kind } from "./validate.ts";
import { join } from "node:path";

export interface Hit {
  path: string;
  line: number;
  heading: string;
  snippet: string;
  score: number;
  kind: Kind | null;
}

const TYPE_ALIASES: Record<string, Kind[]> = {
  topic: ["topic"], topics: ["topic"],
  decision: ["decision"], decisions: ["decision"],
  person: ["person"], people: ["person"],
  journal: ["journal"],
  core: ["core"],
  glossary: ["glossary"],
  question: ["open-questions"], questions: ["open-questions"],
  status: ["status"],
  readme: ["readme"],
  library: ["library-index", "library-card", "library-file"],
};

export function search(root: string, query: string, opts: { type?: string; by?: string; limit?: number } = {}): Hit[] {
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  if (!terms.length) return [];
  const kinds = opts.type ? TYPE_ALIASES[opts.type.toLowerCase()] : undefined;
  if (opts.type && !kinds) throw new Error(`unknown type "${opts.type}"; use one of ${Object.keys(TYPE_ALIASES).join(", ")}`);
  // `by`: a person's own files, and whatever their agent signed. The agent can be any ("Alice's Claude",
  // "Alice's Codex", "Alice's agent"), so a signature is the name where signatures go: after "·" in a
  // History line or a journal header, after "by" ("Approved by Alice's Codex") and in `updated_by:`.
  // "Found by Alice's team" is a sentence: an agent's name starts with a capital.
  let signedBy: ((text: string, lower: string) => boolean) | null = null;
  if (opts.by) {
    const name = displayName(loadPeople(root), opts.by);
    const signature = new RegExp(`(?:·\\s*|\\b[Bb]y:?\\s*["']?|_by:\\s*["']?)${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'s (?:agent\\b|\\p{Lu})`, "u");
    const before = `${name}'s claude`.toLowerCase(); // how every signature so far reads, wherever it stands
    signedBy = (text, lower) => signature.test(text) || lower.includes(before);
  }

  const hits: Hit[] = [];
  for (const rel of walk(join(root, "brain"))) {
    if (!rel.endsWith(".md") && !rel.endsWith(".extract.txt")) continue;
    const path = `brain/${rel}`;
    const c = classify(path);
    if (kinds && (!c.kind || !kinds.includes(c.kind))) continue;
    const lines = read(root, path).split("\n");
    // Split into sections at headings.
    let start = 0;
    const sections: { line: number; heading: string; text: string }[] = [];
    for (let i = 0; i <= lines.length; i++) {
      if (i === lines.length || (i > start && /^#{1,4} /.test(lines[i]))) {
        const chunk = lines.slice(start, i);
        sections.push({ line: start + 1, heading: (chunk[0] ?? "").replace(/^#+\s*/, ""), text: chunk.join("\n") });
        start = i;
      }
    }
    for (const s of sections) {
      const lower = s.text.toLowerCase();
      if (signedBy && c.owner !== opts.by && !signedBy(s.text, lower)) continue;
      let score = 0;
      let matched = 0;
      for (const t of terms) {
        const n = lower.split(t).length - 1;
        if (n) matched++;
        score += Math.min(n, 5) + (s.heading.toLowerCase().includes(t) ? 3 : 0) + (path.toLowerCase().includes(t) ? 2 : 0);
      }
      if (!matched) continue;
      if (matched === terms.length) score *= 2;
      const first = terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
      const from = Math.max(0, first - 80);
      const snippet = (from > 0 ? "…" : "") + s.text.slice(from, from + 240).replace(/\s+/g, " ").trim() + (from + 240 < s.text.length ? "…" : "");
      hits.push({ path, line: s.line, heading: s.heading, snippet, score, kind: c.kind });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit ?? 8);
}

export function formatHits(hits: Hit[]): string {
  if (!hits.length) return "No matches in the brain. If nobody knows, add it to brain/open-questions.md instead of guessing.";
  return hits.map((h) => `- ${h.path}:${h.line} · ${h.heading}\n  ${h.snippet}`).join("\n");
}
