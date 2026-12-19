// Triage of brain pull requests: "routine, merge it" or "needs a person". Plain code, no model, so the
// decision is the same every time and always comes with its reasons. Routine changes merge as soon as
// the checks are green (.github/workflows/automerge.yml); the rest waits for /unitas:review. Mistakes
// in what merged are caught afterwards (the nightly check) and are one revert away.
import { git, gitOk } from "./git.ts";
import { classify, isGenerated, isDirectToMain } from "./validate.ts";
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

/** True when every line of `before` (blank lines and `updated_by` aside) is still in `after`, in the same order. */
function keeps(before: string[], after: string[]): boolean {
  const a = before.filter((l) => l.trim() && !NOISE.test(l));
  let i = 0;
  for (const line of after) if (i < a.length && line === a[i]) i++;
  return i === a.length;
}

/** A file as its frontmatter lines (between the two "---") and the lines under them. */
function parts(text: string): { head: string[]; body: string[] } {
  const src = text.replace(/\r\n/g, "\n");
  const { data, bodyStartLine } = parseFrontmatter(src);
  const lines = src.replace(/^\uFEFF/, "").split("\n");
  return data ? { head: lines.slice(1, bodyStartLine - 2), body: lines.slice(bodyStartLine - 1) } : { head: [], body: lines };
}

/**
 * True when `after` keeps every line of `before`, in order (it only adds lines, apart from `updated_by`).
 * The frontmatter and the text under it are compared each on their own: a file whose old frontmatter
 * was pushed down into the text, under a new block, did not "only add".
 */
export function onlyAdds(before: string, after: string): boolean {
  const b = parts(before);
  const a = parts(after);
  return keeps(b.head, a.head) && keeps(b.body, a.body);
}

function field(text: string | null, key: string): string[] {
  if (!text) return [];
  const { data } = parseFrontmatter(text.replace(/\r\n/g, "\n"));
  return data ? list(data, key) : [];
}

const owners = (text: string | null) => field(text, "owners");

/**
 * True when `owners` and `covers` read the same before and after. "Only adds" is not enough on its
 * own: a line added to a block list adds text and still hands the topic to someone else or widens
 * what it is shown for.
 */
export function sameOwnersAndCovers(before: string, after: string): boolean {
  return ["owners", "covers"].every((k) => JSON.stringify(field(before, k)) === JSON.stringify(field(after, k)));
}

/**
 * True when a `covers` glob names no folder or file ("**", "**\/*", "*"): it matches the whole
 * project, so the topic would be handed to every agent for every file it touches.
 */
export function coversEverything(text: string | null): boolean {
  return field(text, "covers").some((c) => /^[*?./]+$/.test(c.trim()));
}

/**
 * The people pages at `rev`: every markdown file in brain/people, by the brain ID in its name (null for
 * a name that isn't a brain ID, which still counts as a page).
 */
async function peopleAt(dir: string, rev: string): Promise<(string | null)[]> {
  const r = await git(dir, ["ls-tree", "-r", "-z", "--name-only", rev, "--", "brain/people"]);
  if (!r.ok) return [];
  return r.stdout.split("\0").filter((f) => f.endsWith(".md")).map((f) => classify(f).owner ?? null);
}

async function at(dir: string, rev: string, path: string): Promise<string | null> {
  const r = await git(dir, ["show", `${rev}:${path}`]);
  return r.ok ? r.stdout : null;
}

const QUESTION = /^### (Q-\d{4}) /gm;

/**
 * Decide whether the change from `base` to `head` is routine. `base` is main as it is now (every caller
 * passes `origin/main`), never the commit the proposal was cut from; `author` is the proposer's brain ID
 * (from their GitHub login); every non-merge commit must carry their `Brain-Agent` trailer.
 */
export async function triage(dir: string, base: string, head: string, author: string | null): Promise<Triage> {
  const needs: string[] = [];
  const ok: string[] = [];
  if (!author) needs.push("the proposer isn't on a people page (no matching GitHub login)");

  // A brain with one member has nobody else to review: that person's brain content is routine.
  // Who is a member, and who owns a doc, is read from main as it is now, never from the proposal: a
  // proposal that deletes the other pages or names itself owner, or one cut from an old commit where
  // its author was still alone, must not decide that for itself.
  const members = await peopleAt(dir, base);
  const alone = Boolean(author) && members.length === 1 && members[0] === author;
  const ownsOnMain = async (path: string) => Boolean(author) && owners(await at(dir, base, path)).includes(author as string);

  // What a proposal changed is measured from the commit it left main at, so that what teammates
  // merged since then doesn't count as this proposal's change.
  const mergeBase = await git(dir, ["merge-base", base, head]);
  const from = (mergeBase.ok && mergeBase.stdout.trim()) || base;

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
    if (c.kind === null || c.kind === "keep" || isGenerated(c) || isDirectToMain(c)) {
      needs.push(`\`${name}\` is written only by tools or isn't a brain file`);
      continue;
    }
    if (alone) {
      ok.push(`\`${name}\`: the proposer is the only member of this brain`);
      continue;
    }
    const before = status === "A" ? null : await at(dir, from, path);
    const after = status === "D" ? null : await at(dir, head, path);
    switch (c.kind) {
      case "core":
      case "readme":
        needs.push(`\`${name}\` holds the rules and facts every agent reads first`);
        break;
      case "library-index":
      case "library-card":
      case "library-file":
        needs.push(`\`${name}\` is in the library (project files and data)`);
        break;
      case "decision":
        if (status === "A") needs.push(`\`${name}\` is a new decision`);
        else if (status === "D") needs.push(`\`${name}\` deletes a decision`);
        else if (await ownsOnMain(path)) ok.push(`\`${name}\`: the proposer owns this decision`);
        else needs.push(`\`${name}\` changes someone else's decision`);
        break;
      case "topic":
        if (status === "A") {
          if (coversEverything(after)) needs.push(`\`${name}\` is a new topic that covers the whole project, so every agent would get it with every file`);
          else ok.push(`\`${name}\`: a new topic`);
        } else if (status === "D") needs.push(`\`${name}\` deletes a topic`);
        else if (await ownsOnMain(path)) ok.push(`\`${name}\`: the proposer owns this topic`);
        else if (before && after && !sameOwnersAndCovers(before, after)) needs.push(`\`${name}\` changes who owns the topic or what it covers`);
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
