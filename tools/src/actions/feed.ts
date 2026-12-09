// GitHub Action step: post brain changes to Discord through channel webhooks.
// #unitas-review: one card per brain pull request, edited in place as it moves on (yellow while it waits,
// orange when changes are asked for, green once merged, grey when closed), plus a short ping for each
// review comment and a red warning for anything pushed to main without review.
// #unitas-feed: one post per accepted change (a merged PR, or a save straight to main).
// UNITAS_PROJECT=1: the project repo's own workflow runs this file (checked out from Unitas main) for its pull
// requests. Then GITHUB_REPOSITORY and GITHUB_TOKEN are the project's, the cards say "Project PR", there is no
// triage, and pushes to the project's main are not posted.
// The wording lives in feedcards.ts. Runs from main's code only (the workflows check out main).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadPeople, agentName, type Person } from "../brain.ts";
import { classify, isPersonal, isGenerated, isDirectToMain } from "../validate.ts";
import { codeRoot } from "../config.ts";
import {
  COLORS, cardId, withCardId, cleanTitle, reviewCard, mergedPost, reviewPing, directPost, parseTriage, reviewer,
  type Embed, type CardPR, type CardFile, type CardReview, type CardInput,
} from "../feedcards.ts";

const env = process.env;
const repo = env.GITHUB_REPOSITORY ?? "";
const project = env.UNITAS_PROJECT === "1";
const api = env.GITHUB_API_URL ?? "https://api.github.com";
const people: Person[] = loadPeople(codeRoot);
const ids = people.map((p) => p.id);

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
// Keep Discord from rendering mentions or links people didn't intend; allowed_mentions also blocks pings.
const safe = (s: string) => s.replace(/@(everyone|here)/g, "@​$1").replace(/<@/g, "<​@");

async function gh<T>(path: string, method = "GET", body?: unknown): Promise<T | null> {
  if (!env.GITHUB_TOKEN) return null;
  const r = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) console.log(`GitHub answered ${r.status} for ${method} ${path}`);
  return r.ok ? ((await r.json()) as T) : null;
}

// A person's Claude posts with the picture from their people page (`avatar:`); everyone else uses the webhook's own.
function avatarFor(username: string): string | undefined {
  const url = people.find((p) => agentName(people, p.id) === username)?.avatar;
  return url && /^https:\/\/\S+$/.test(url) ? url : undefined;
}

function payload(embed: Embed): Embed {
  return { ...embed, title: clip(safe(embed.title), 256), description: embed.description ? clip(safe(embed.description), 3900) : undefined };
}

async function discord(method: string, url: string, body: unknown): Promise<{ id?: string } | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (r.ok) return (await r.json().catch(() => ({}))) as { id?: string };
    if (r.status === 429) {
      const data = (await r.json().catch(() => ({}))) as { retry_after?: number };
      await new Promise((res) => setTimeout(res, Math.ceil((data.retry_after ?? 1) * 1000)));
      continue;
    }
    console.log(`Discord answered ${r.status}: ${clip(await r.text(), 200)}`);
    return null;
  }
  return null;
}

/** Post a message; returns its id (so a review card can be edited later). */
async function post(webhook: string | undefined, username: string, embed: Embed): Promise<string | null> {
  if (!webhook) {
    console.log(`(no webhook configured) ${username}: ${embed.title}`);
    return null;
  }
  const msg = await discord("POST", `${webhook}?wait=true`, { username: clip(username, 80), avatar_url: avatarFor(username), allowed_mentions: { parse: [] }, embeds: [payload(embed)] });
  return msg?.id ?? null;
}

async function edit(webhook: string | undefined, id: string, embed: Embed): Promise<boolean> {
  if (!webhook) return false;
  return (await discord("PATCH", `${webhook}/messages/${id}`, { allowed_mentions: { parse: [] }, embeds: [payload(embed)] })) !== null;
}

function trailer(message: string, key: string): string {
  return new RegExp(`^${key}:\\s*(\\S+)\\s*$`, "mi").exec(message)?.[1]?.toLowerCase() ?? "";
}

function whoFromLogin(login: string): string {
  const p = people.find((x) => x.github && x.github.toLowerCase() === login.toLowerCase());
  return p ? p.name : login;
}

function proposerId(pr: CardPR): string {
  const id = /^([a-z][a-z0-9-]*)\//.exec(pr.head.ref)?.[1] ?? trailer(pr.body ?? "", "Brain-Agent");
  return id && people.some((p) => p.id === id) ? id : "";
}

const isCode = (f: string) => /^(tools|integration|hub|\.github|\.claude-plugin)\//.test(f) || f === "unitas.config.json";

function fileList(files: string[], max = 10): string {
  const lines = files.slice(0, max).map((f) => `• \`${f.replace(/^brain\//, "")}\``);
  if (files.length > max) lines.push(`• …and ${files.length - max} more`);
  return lines.join("\n");
}

/** Everything a card needs, read fresh from GitHub. */
async function cardInput(n: number): Promise<CardInput | null> {
  const pr = await gh<CardPR>(`/repos/${repo}/pulls/${n}`);
  if (!pr) return null;
  const files = (await gh<CardFile[]>(`/repos/${repo}/pulls/${n}/files?per_page=50`)) ?? [];
  const reviews = (await gh<CardReview[]>(`/repos/${repo}/pulls/${n}/reviews?per_page=100`)) ?? [];
  if (project) {
    // A person opens a project PR (or Dependabot does); their Claude may have written it, but they answer for it.
    const who = whoFromLogin(pr.user.login);
    return { pr, files, reviews, triage: null, proposer: who, proposerName: who, ids, nameOf: whoFromLogin, now: new Date().toISOString(), project };
  }
  const comments = (await gh<{ body: string }[]>(`/repos/${repo}/issues/${n}/comments?per_page=100`)) ?? [];
  const id = proposerId(pr);
  return {
    pr, files, reviews,
    triage: parseTriage(comments.find((c) => c.body.startsWith("<!-- unitas-triage -->"))?.body ?? null),
    proposer: id ? agentName(people, id) : whoFromLogin(pr.user.login),
    proposerName: id ? (people.find((p) => p.id === id)?.name ?? id) : whoFromLogin(pr.user.login),
    ids,
    nameOf: whoFromLogin,
    now: new Date().toISOString(),
  };
}

/** Post the PR's review card, or update it if it already has one. */
async function card(n: number, create: boolean): Promise<CardInput | null> {
  const input = await cardInput(n);
  if (!input) return null;
  const id = cardId(input.pr.body);
  if (id) {
    if (!(await edit(env.UNITAS_REVIEW_WEBHOOK, id, reviewCard(input)))) console.log(`Couldn't update the card for #${n}.`);
    return input;
  }
  if (!create) {
    console.log(`#${n} has no review card (opened before cards existed); nothing to update.`);
    return input;
  }
  const newId = await post(env.UNITAS_REVIEW_WEBHOOK, input.proposer, reviewCard(input));
  if (newId) {
    await gh(`/repos/${repo}/pulls/${n}`, "PATCH", { body: withCardId(input.pr.body, newId) });
    // The PR may have moved on (auto-merge) while the card was being posted: draw it once more.
    const again = await cardInput(n);
    if (again) await edit(env.UNITAS_REVIEW_WEBHOOK, newId, reviewCard(again));
  }
  return input;
}

interface PushCommit {
  id: string;
  message: string;
  url: string;
  author: { name: string; username?: string };
  added?: string[];
  modified?: string[];
  removed?: string[];
}

async function onPush(event: { commits: PushCommit[] }): Promise<void> {
  for (const c of event.commits ?? []) {
    const agentId = trailer(c.message, "Brain-Agent");
    if (agentId === "unitas-bot" || c.author.name === "unitas-bot") continue;
    // A merged PR gets its own post (and its card turns green); only saves straight to main are posted here.
    const prs = (await gh<{ number: number; merged_at: string | null }[]>(`/repos/${repo}/commits/${c.id}/pulls`)) ?? [];
    if (prs.some((p) => p.merged_at)) continue;
    let files = [...new Set([...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])])];
    if (!files.length) {
      // Some push events (e.g. the first push of a branch) come without file lists; ask the API.
      const detail = await gh<{ files?: { filename: string }[] }>(`/repos/${repo}/commits/${c.id}`);
      files = (detail?.files ?? []).map((f) => f.filename);
    }
    if (!files.length) continue;
    const who = agentId ? agentName(people, agentId) : c.author.name;
    const subject = c.message.split("\n")[0];
    await post(env.UNITAS_FEED_WEBHOOK, who, { ...directPost(subject, files, c.id, ids), url: c.url });

    // Warnings: shared files or Unitas code straight to main, or someone else's personal files.
    const shared = files.filter((f) => f.startsWith("brain/") && !isPersonal(classify(f)) && !isGenerated(classify(f)) && !isDirectToMain(classify(f)));
    const code = files.filter(isCode);
    const foreign = files.filter((f) => {
      const k = classify(f);
      return isPersonal(k) && agentId && k.owner !== agentId;
    });
    const problems: string[] = [];
    if (shared.length) problems.push(`Shared docs changed without review:\n${fileList(shared)}`);
    if (code.length) problems.push(`Unitas code or config changed without review (it runs on everyone's machine):\n${fileList(code)}`);
    if (foreign.length) problems.push(`Another person's personal files changed:\n${fileList(foreign)}`);
    if (files.some((f) => f.startsWith("brain/")) && !agentId) problems.push("The commit has no `Brain-Agent:` trailer, so it wasn't made with brain-save.");
    if (problems.length)
      await post(env.UNITAS_REVIEW_WEBHOOK, who, {
        title: `⚠ Pushed straight to main: ${cleanTitle(subject, ids)}`,
        url: c.url,
        description: `${problems.join("\n\n")}\n\nPlease review it after the fact, and revert or correct it if needed.`,
        color: COLORS.warn,
      });
  }
}

async function onPullRequest(event: { action: string; pull_request: CardPR & { draft?: boolean } }): Promise<void> {
  const pr = event.pull_request;
  if (["opened", "reopened", "ready_for_review"].includes(event.action)) {
    if (!pr.draft) await card(pr.number, true);
  } else if (event.action === "closed") {
    const input = await card(pr.number, false);
    if (input?.pr.merged) await post(env.UNITAS_FEED_WEBHOOK, input.proposer, mergedPost(input));
  }
}

async function onReview(event: { action: string; review: CardReview; pull_request: CardPR }): Promise<void> {
  if (event.action !== "submitted") return;
  const { review, pull_request: pr } = event;
  await card(pr.number, false);
  const ping = reviewPing(review, pr, ids, whoFromLogin, project);
  if (ping) await post(env.UNITAS_REVIEW_WEBHOOK, reviewer(review, whoFromLogin).who, ping);
}

/** Post the current stale list (after the nightly staleness check changed STALE.md). */
async function postStale(): Promise<void> {
  const text = readFileSync(join(codeRoot, "brain", "STALE.md"), "utf8").replace(/\r\n/g, "\n");
  const items = text.split("\n").filter((l) => l.startsWith("- "));
  await post(env.UNITAS_FEED_WEBHOOK, "Unitas", {
    title: items.length ? `🔍 ${items.length} doc(s) may be out of date` : "✅ No out-of-date docs any more",
    url: `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/blob/main/brain/STALE.md`,
    description: items.length
      ? `${items.slice(0, 10).map((l) => "• " + l.slice(2)).join("\n")}${items.length > 10 ? `\n• …and ${items.length - 10} more` : ""}\n\nThe project code under these docs changed since they were last checked. \`/unitas:curate\` re-checks them.`
      : "Every checked doc matches the project's main again.",
    color: items.length ? COLORS.waiting : COLORS.done,
  });
}

async function main(): Promise<void> {
  const [mode, arg] = [process.argv[2], Number(process.argv[3])];
  // --stale: post the stale list. --pr <n>: card for a PR a workflow opened (a PR opened with GITHUB_TOKEN
  // triggers no feed run). --refresh <n>: redraw a PR's card (after the auto-merge triage).
  // --auto-merged <n>: a routine PR the auto-merge workflow merged (a merge with GITHUB_TOKEN triggers no
  // other workflow, so the usual "closed" handling doesn't happen).
  if (mode === "--stale") return postStale();
  if (mode === "--pr") return void (await card(arg, true));
  if (mode === "--refresh") return void (await card(arg, false));
  if (mode === "--auto-merged") {
    const input = await card(arg, false);
    if (input) await post(env.UNITAS_FEED_WEBHOOK, input.proposer, mergedPost(input));
    return;
  }
  const name = env.GITHUB_EVENT_NAME ?? "";
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
  if (name === "push" && project) console.log("Pushes to the project's main are not posted.");
  else if (name === "push") await onPush(event);
  else if (name === "pull_request" || name === "pull_request_target") await onPullRequest(event);
  else if (name === "pull_request_review") await onReview(event);
  else console.log(`Nothing to post for ${name}.`);
}

main().catch((e: unknown) => {
  // A feed problem must never fail the brain's checks.
  console.log(`Feed failed: ${e instanceof Error ? e.message : String(e)}`);
});
