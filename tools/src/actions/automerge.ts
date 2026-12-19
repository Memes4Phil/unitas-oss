// GitHub Action step (after the Validate workflow passed on a pull request): triage the brain PR and
// merge it when it is routine, or say on the PR why it needs a person. Runs main's code only (the
// workflow checks out main); the PR's content is read through git as data, never run.
import { appendFileSync } from "node:fs";
import { git } from "../git.ts";
import { codeRoot } from "../config.ts";
import { loadPeople } from "../brain.ts";
import { triage } from "../triage.ts";

const env = process.env;
const repo = env.GITHUB_REPOSITORY ?? "";
const apiBase = env.GITHUB_API_URL ?? "https://api.github.com";
const MARKER = "<!-- unitas-triage -->";

async function api<T>(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T | null }> {
  const r = await fetch(`${apiBase}${path}`, {
    method,
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: T | null = null;
  try { data = text ? (JSON.parse(text) as T) : null; } catch { /* not JSON */ }
  return { ok: r.ok, status: r.status, data };
}

interface PR {
  number: number;
  title: string;
  draft: boolean;
  user: { login: string };
  head: { sha: string; ref: string; repo: { full_name: string } | null };
}

function output(key: string, value: string): void {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${key}<<EOF_UNITAS\n${value}\nEOF_UNITAS\n`);
}

async function comment(n: number, body: string): Promise<void> {
  // One triage comment per PR, updated in place, so pushes don't stack up comments.
  const list = await api<{ id: number; body: string }[]>("GET", `/repos/${repo}/issues/${n}/comments?per_page=100`);
  const mine = (list.data ?? []).find((c) => c.body.startsWith(MARKER));
  if (mine?.body === body) return;
  if (mine) await api("PATCH", `/repos/${repo}/issues/comments/${mine.id}`, { body });
  else await api("POST", `/repos/${repo}/issues/${n}/comments`, { body });
}

async function main(): Promise<void> {
  const headSha = env.HEAD_SHA ?? "";
  const branch = env.HEAD_BRANCH ?? "";
  const owner = repo.split("/")[0];
  const prs = await api<PR[]>("GET", `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  const pr = prs.data?.[0];
  if (!pr) return console.log(`No open pull request for ${branch}.`);
  if (pr.draft) return console.log(`#${pr.number} is a draft.`);
  output("pr", String(pr.number));
  if (pr.head.repo?.full_name !== repo) return console.log(`#${pr.number} comes from a fork; it needs a person.`);
  if (pr.head.sha !== headSha) return console.log(`#${pr.number} has a newer commit; its own check run decides.`);

  const author = loadPeople(codeRoot).find((p) => p.github && p.github.toLowerCase() === pr.user.login.toLowerCase())?.id ?? null;
  await git(codeRoot, ["fetch", "--quiet", "origin", headSha]);
  // Against main as it is now, not the commit the branch was cut from: who is a member and who owns a
  // doc is read from there, and a branch cut from an old commit must not get that commit's answers.
  const t = await triage(codeRoot, "origin/main", headSha, author);
  const reasons = t.reasons.map((r) => `- ${r}`).join("\n");
  console.log(`#${pr.number}: ${t.auto ? "routine" : "needs a person"}\n${reasons}`);

  if (!t.auto) {
    await comment(pr.number, `${MARKER}\n**Needs a person** (it doesn't merge by itself):\n${reasons}\n\nAnyone but the proposer can review it with \`/unitas:review\` (brain/README.md, Review and approval).`);
    return;
  }
  const merge = await api<{ merged: boolean; message?: string }>("PUT", `/repos/${repo}/pulls/${pr.number}/merge`, {
    merge_method: "squash",
    sha: headSha,
    commit_title: `${pr.title} (#${pr.number})`,
  });
  if (!merge.ok || !merge.data?.merged) {
    console.log(`Merge failed (${merge.status}): ${merge.data?.message ?? ""}`);
    await comment(pr.number, `${MARKER}\nRoutine change, but the automatic merge failed (${merge.data?.message ?? merge.status}). A person can merge it.`);
    return;
  }
  await comment(pr.number, `${MARKER}\n**Merged automatically** (routine change, checks green):\n${reasons}\n\nSomething wrong? Revert it or record a correction; the nightly check looks at it too.`);
  await api("DELETE", `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`);
  output("merged", String(pr.number));
  output("reasons", t.reasons.join("\n"));
}

main().catch((e: unknown) => {
  // A triage problem leaves the PR for a person; it must never break anything else.
  console.log(`Auto-merge failed: ${e instanceof Error ? e.message : String(e)}`);
});
