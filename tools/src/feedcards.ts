// What the Discord posts say. Pure functions only (no network, no env), so the wording is tested.
// #unitas-review gets one card per brain pull request, and one per project pull request (the project repo
// runs feed.ts with UNITAS_PROJECT=1; those cards say "Project PR"). The card is edited in place as the PR
// moves on: yellow while it waits, orange when changes are asked for, green once merged, grey when closed
// unmerged. #unitas-feed gets one post per accepted change.

export interface Embed {
  title: string;
  url?: string;
  description?: string;
  color?: number;
  footer?: { text: string };
  timestamp?: string;
}

export interface CardPR {
  number: number;
  title: string;
  html_url: string;
  state: string; // "open" | "closed"
  merged?: boolean;
  merged_at?: string | null;
  merged_by?: { login: string } | null;
  user: { login: string };
  head: { ref: string };
  body: string | null;
}

export interface CardFile {
  filename: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface CardReview {
  user: { login: string };
  state: string; // APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED
  body: string | null;
}

export const COLORS = { feed: 0x3b82f6, waiting: 0xf59e0b, changes: 0xf97316, warn: 0xdc2626, done: 0x16a34a, closed: 0x6b7280 };

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const short = (f: string) => f.replace(/^brain\//, "");

/** The Discord message id of a PR's review card, kept as a hidden comment in the PR body. */
const CARD = /<!-- unitas-discord:(\d+) -->/;
export const cardId = (body: string | null): string | null => CARD.exec(body ?? "")?.[1] ?? null;
export const withCardId = (body: string | null, id: string): string => `${(body ?? "").replace(CARD, "").trimEnd()}\n\n<!-- unitas-discord:${id} -->`;

/** "erin: erin: handoff: …" → "handoff: …": the person is already the post's author. */
export function cleanTitle(title: string, ids: string[]): string {
  let t = title.trim();
  for (let changed = true; changed; ) {
    changed = false;
    for (const id of ids) {
      const prefix = `${id}:`;
      if (t.toLowerCase().startsWith(prefix)) {
        t = t.slice(prefix.length).trimStart();
        changed = true;
      }
    }
  }
  return t.replace(/\s*\(#\d+\)$/, "") || title;
}

export function fileLines(files: CardFile[], max = 10): string {
  if (!files.length) return "(no file list)";
  const lines = files.slice(0, max).map((f) => `• \`${short(f.filename)}\` +${f.additions} −${f.deletions}`);
  if (files.length > max) lines.push(`• …and ${files.length - max} more`);
  return lines.join("\n");
}

/**
 * Who wrote a review: the signature ("Approved by Alice's Claude: …", or Unitas's "Approved by Unitas for Carol: …")
 * or the GitHub account's person.
 */
export function reviewer(r: CardReview, nameOf: (login: string) => string): { who: string; text: string } {
  const body = oneLine(r.body ?? "");
  const m = /^(?:Approved by )?([A-Z][\w-]*'s Claude|Unitas for [A-Z][\w-]*|Unitas, asked by the author [A-Z][\w-]*)\s*[:,.-]?\s*/.exec(body);
  return m ? { who: m[1], text: body.slice(m[0].length) } : { who: nameOf(r.user.login), text: body };
}

/** The triage comment the auto-merge workflow leaves on the PR. */
export interface Triage {
  kind: "person" | "auto" | "failed";
  reasons: string[];
}

export function parseTriage(comment: string | null): Triage | null {
  if (!comment?.startsWith("<!-- unitas-triage -->")) return null;
  const reasons = comment.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).replace(/`/g, ""));
  if (comment.includes("**Needs a person**")) return { kind: "person", reasons };
  if (comment.includes("**Merged automatically**")) return { kind: "auto", reasons };
  return { kind: "failed", reasons };
}

/** The latest approving or change-requesting review per reviewer (comments don't change the status). */
function verdicts(reviews: CardReview[], nameOf: (login: string) => string): { approved: string[]; changes: string[] } {
  const last = new Map<string, string>();
  for (const r of reviews) if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED") last.set(reviewer(r, nameOf).who, r.state);
  const approved = [...last].filter(([, s]) => s === "APPROVED").map(([w]) => w);
  const changes = [...last].filter(([, s]) => s === "CHANGES_REQUESTED").map(([w]) => w);
  return { approved, changes };
}

const and = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const AUTO_MERGER = /^(github-actions(\[bot\])?|unitas-bot)$/i;

export interface CardInput {
  pr: CardPR;
  files: CardFile[];
  reviews: CardReview[];
  triage: Triage | null;
  proposer: string; // "Erin's Claude"
  proposerName: string; // "Erin"
  ids: string[];
  nameOf: (login: string) => string;
  now?: string;
  /** A pull request in the project repo, not the brain: no triage, a person reviews every one. */
  project?: boolean;
}

/** "PR #31" for the brain, "Project PR #30" for the project, so the two numbers can't be mixed up. */
export const prLabel = (n: number, project = false): string => `${project ? "Project PR" : "PR"} #${n}`;

/** The PR's state in one line, plus the card colour. */
export function status(i: CardInput): { line: string; color: number; done: boolean } {
  const { pr, triage } = i;
  const v = verdicts(i.reviews, i.nameOf);
  if (pr.merged || pr.merged_at) {
    if (AUTO_MERGER.test(pr.merged_by?.login ?? "") || triage?.kind === "auto")
      return { line: "🟢 **Merged automatically**: routine change, no review needed.", color: COLORS.done, done: true };
    if (v.approved.length) return { line: `🟢 **Reviewed and merged**: approved by ${and(v.approved)}.`, color: COLORS.done, done: true };
    return { line: `🟢 **Merged** by ${i.nameOf(pr.merged_by?.login ?? pr.user.login)}, without an approving review.`, color: COLORS.done, done: true };
  }
  if (pr.state === "closed")
    return { line: `⚪ **Closed without merging.** Nothing changed in the ${i.project ? "project" : "brain"}.`, color: COLORS.closed, done: true };
  if (v.changes.length) {
    const fix = i.project ? `${i.proposerName} fixes it and pushes again.` : `${i.proposerName}'s Claude fixes it and saves again.`;
    return { line: `🟠 **Changes requested** by ${and(v.changes)}. ${fix}`, color: COLORS.changes, done: false };
  }
  if (v.approved.length) return { line: `🟡 **Approved** by ${and(v.approved)}, waiting to be merged.`, color: COLORS.waiting, done: false };
  if (i.project)
    return {
      line: `🟡 **Waiting for a review.** Anyone but ${i.proposerName} can review it (or the Unitas Discord bot, if your team runs it: \`/review ${pr.number}\` with repo project)`,
      color: COLORS.waiting,
      done: false,
    };
  if (triage?.kind === "person")
    return { line: `🟡 **Waiting for a review.** Anyone but ${i.proposerName} can review it: \`/unitas:review ${pr.number}\``, color: COLORS.waiting, done: false };
  if (triage?.kind === "failed") return { line: "🟡 **Routine, but the automatic merge failed.** Anyone can merge it.", color: COLORS.waiting, done: false };
  return { line: "🟡 **Checks running.** A routine change merges by itself; anything else waits for a review.", color: COLORS.waiting, done: false };
}

/** The review card in #unitas-review: rebuilt from GitHub's current state on every update. */
export function reviewCard(i: CardInput): Embed {
  const { pr, files, triage } = i;
  const s = status(i);
  const parts = [s.line];
  if (!s.done && triage?.kind === "person" && triage.reasons.length) parts.push(`Why it needs a person:\n${triage.reasons.map((r) => `• ${r}`).join("\n")}`);
  parts.push(`**Changes**\n${fileLines(files)}`);
  const said = i.reviews
    .filter((r) => r.state !== "DISMISSED" && (r.state !== "COMMENTED" || (r.body ?? "").trim()))
    .map((r) => {
      const { who, text } = reviewer(r, i.nameOf);
      const icon = r.state === "APPROVED" ? "✅" : r.state === "CHANGES_REQUESTED" ? "🟠" : "💬";
      const verb = r.state === "APPROVED" ? "approved" : r.state === "CHANGES_REQUESTED" ? "asked for changes" : "commented";
      return `${icon} ${who} ${verb}${text ? `: ${clip(text, 220)}` : "."}`;
    });
  if (said.length) parts.push(`**Reviews**\n${said.slice(-6).join("\n")}`);
  // The diff preview helps while someone still has to look at it; once it's finished it's noise.
  const first = files.find((f) => f.patch);
  if (!s.done && first?.patch) parts.push(`\`${short(first.filename)}\`\n\`\`\`diff\n${clip(first.patch.replace(/```/g, "ʼʼʼ"), 700)}\n\`\`\``);
  return {
    title: `${s.done ? (s.color === COLORS.done ? "✅ " : "") : ""}${prLabel(pr.number, i.project)} · ${cleanTitle(pr.title, i.ids)}`,
    url: pr.html_url,
    description: parts.join("\n\n"),
    color: s.color,
    footer: { text: `${i.project ? "Opened" : "Proposed"} by ${i.proposer} · ${s.done ? "finished" : "this card updates itself"}` },
    timestamp: i.now,
  };
}

/** The post in #unitas-feed once a PR is merged: what changed and who checked it. */
export function mergedPost(i: CardInput): Embed {
  const s = status(i);
  const v = verdicts(i.reviews, i.nameOf);
  const notes = i.reviews.filter((r) => r.state === "APPROVED").map((r) => reviewer(r, i.nameOf)).filter((r) => r.text);
  let how = s.line.replace(/^🟢 /, "");
  if (i.triage?.kind === "auto" && i.triage.reasons.length && v.approved.length === 0) how += `\n${i.triage.reasons.map((r) => `• ${r}`).join("\n")}`;
  else if (notes.length) how += `\n${notes.map((n) => `> ${n.who}: ${clip(n.text, 300)}`).join("\n")}`;
  return {
    title: `✅ ${cleanTitle(i.pr.title, i.ids)}`,
    url: i.pr.html_url,
    description: `${fileLines(i.files)}\n\n${how}`,
    color: COLORS.done,
    footer: { text: `${prLabel(i.pr.number, i.project)} · merged` },
  };
}

/** A new review comment or change request: a short ping in #unitas-review (the card holds the full story). */
export function reviewPing(r: CardReview, pr: CardPR, ids: string[], nameOf: (login: string) => string, project = false): Embed | null {
  if (r.state !== "CHANGES_REQUESTED" && r.state !== "COMMENTED") return null;
  const { text } = reviewer(r, nameOf);
  if (!text) return null;
  const changes = r.state === "CHANGES_REQUESTED";
  return {
    title: `${changes ? "🟠 Asked for changes on" : "💬 Commented on"} ${prLabel(pr.number, project)} · ${cleanTitle(pr.title, ids)}`,
    url: pr.html_url,
    description: clip(text, 900),
    color: changes ? COLORS.changes : COLORS.waiting,
  };
}

/** A save straight to main (people page, journal, heads-ups): these need no review. */
export function directPost(subject: string, files: string[], sha: string, ids: string[]): Embed {
  const lines = files.slice(0, 10).map((f) => `• \`${short(f)}\``);
  if (files.length > 10) lines.push(`• …and ${files.length - 10} more`);
  return {
    title: cleanTitle(subject, ids),
    description: lines.join("\n"),
    color: COLORS.feed,
    footer: { text: `saved straight to main (own files, no review needed) · ${sha.slice(0, 7)}` },
  };
}
