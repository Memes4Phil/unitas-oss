// Triage of brain pull requests: "routine, merge it" or "needs a person". Plain code, no model, so the
// decision is the same every time and always comes with its reasons. Routine changes merge as soon as
// the checks are green (.github/workflows/automerge.yml); the rest waits for /unitas:review. Mistakes
// in what merged are caught afterwards (the nightly check) and are one revert away.
import { git, gitOk } from "./git.ts";
import { classify } from "./validate.ts";
import { parseFrontmatter, list } from "./frontmatter.ts";

export interface Triage {
  auto: boolean;
  /** Why it merges by itself, or (when auto is false) why it needs a person. */
  reasons: string[];
}

/** Changed lines above which a person looks at it anyway. */
export const MAX_AUTO_LINES = 200;

/** Frontmatter lines that change with every edit and say nothing about the content. */
const NOISE = /^updated_by:/;

/** True when `after` keeps every line of `before`, in order (it only adds lines, apart from `updated_by`). */
export function onlyAdds(before: string, after: string): boolean {
  const a = before.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim() && !NOISE.test(l));
  const b = after.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  for (const line of b) if (i < a.length && line === a[i]) i++;
  return i === a.length;
}

function owners(text: string | null): string[] {
  if (!text) return [];
  const { data } = parseFrontmatter(text.replace(/\r\n/g, "\n"));
  return data ? list(data, "owners") : [];
}

async function at(dir: string, rev: string, path: string): Promise<string | null> {
  const r = await git(dir, ["show", `${rev}:${path}`]);
  return r.ok ? r.stdout : null;
}

const QUESTION = /^### (Q-\d{4}) /gm;

/**
 * Decide whether the change from `base` to `head` is routine. `author` is the proposer's brain ID
 * (from their GitHub login); every non-merge commit must carry their `Brain-Agent` trailer.
 */
export async function triage(dir: string, base: string, head: string, author: string | null): Promise<Triage> {
  const needs: string[] = [];
  const ok: string[] = [];
  if (!author) needs.push("the proposer isn't on a people page (no matching GitHub login)");

  // Commits by someone else on the branch (merges from main excepted) need a person.
  // One line per commit: "<sha> <Brain-Agent or nothing>".
  const log = await gitOk(dir, ["log", "--no-merges", "--format=%H %(trailers:key=Brain-Agent,valueonly,separator=)", `${base}..${head}`]);
  const agents = log.split("\n").filter((l) => l.trim()).map((l) => l.slice(41).trim().toLowerCase());
  if (agents.some((a) => !a)) needs.push("a commit has no Brain-Agent trailer (not made with brain-save)");
  const others = [...new Set(agents.filter((a) => a && a !== author))];
  if (author && others.length) needs.push(`it has commits by someone else (${others.join(", ")})`);

  const stat = await gitOk(dir, ["diff", "--numstat", "--no-renames", `${base}...${head}`]);
  const lines = stat.split("\n").filter(Boolean).reduce((n, l) => n + (Number(l.split("\t")[0]) || 0) + (Number(l.split("\t")[1]) || 0), 0);
  if (lines > MAX_AUTO_LINES) needs.push(`it's a big change (${lines} lines; more than ${MAX_AUTO_LINES} gets a person)`);

  const changes = (await gitOk(dir, ["diff", "--name-status", "--no-renames", `${base}...${head}`])).split("\n").filter(Boolean);
  if (!changes.length) needs.push("it changes nothing");
  for (const row of changes) {
    const [status, path] = row.split("\t");
    const c = classify(path);
    const name = path.replace(/^brain\//, "");
    if (!path.startsWith("brain/")) {
      needs.push(`\`${path}\` is Unitas code or config (it runs on everyone's machine)`);
      continue;
    }
    const before = status === "A" ? null : await at(dir, base, path);
    const after = status === "D" ? null : await at(dir, head, path);
    switch (c.kind) {
      case "core":
      case "readme":
        needs.push(`\`${name}\` holds the rules and facts every Claude reads first`);
        break;
      case "library-index":
      case "library-card":
      case "library-file":
        needs.push(`\`${name}\` is in the library (project files and data)`);
        break;
      case "decision":
        if (status === "A") needs.push(`\`${name}\` is a new decision`);
        else if (status === "D") needs.push(`\`${name}\` deletes a decision`);
        else if (author && owners(before).includes(author)) ok.push(`\`${name}\`: the proposer owns this decision`);
        else needs.push(`\`${name}\` changes someone else's decision`);
        break;
      case "topic":
        if (status === "A") ok.push(`\`${name}\`: a new topic`);
        else if (status === "D") needs.push(`\`${name}\` deletes a topic`);
        else if (author && owners(before).includes(author)) ok.push(`\`${name}\`: the proposer owns this topic`);
        else if (before && after && onlyAdds(before, after)) ok.push(`\`${name}\`: only adds to the topic`);
        else needs.push(`\`${name}\` rewords or removes text in someone else's topic`);
        break;
      case "open-questions": {
        const ids = (t: string | null) => new Set([...(t ?? "").matchAll(QUESTION)].map((m) => m[1]));
        const gone = [...ids(before)].filter((q) => !ids(after).has(q));
        if (gone.length) needs.push(`\`${name}\` removes ${gone.join(", ")} (questions are never deleted)`);
        else ok.push(`\`${name}\`: new questions or answers`);
        break;
      }
      case "glossary":
        if (before && after && onlyAdds(before, after)) ok.push(`\`${name}\`: only adds entries`);
        else needs.push(`\`${name}\` rewords or removes glossary entries`);
        break;
      case "person":
      case "journal":
        if (c.owner === author) ok.push(`\`${name}\`: the proposer's own page`);
        else needs.push(`\`${name}\` is ${c.owner}'s personal file`);
        break;
      default:
        needs.push(`\`${name}\` is written only by tools or isn't a brain file`);
    }
  }
  return needs.length ? { auto: false, reasons: needs } : { auto: true, reasons: ok };
}
