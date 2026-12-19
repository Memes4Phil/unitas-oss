// Which repository is this? The brief, the topic hand-over and the reminder belong in the team's
// project repository only. Remotes are compared by their exact owner/name, never by a piece of the
// name: "acme/shop" must not match "someone-else/shopify-theme".
import { gitSync } from "./git.ts";
import type { Config } from "./config.ts";

/** "owner/name" (lower case, without ".git") of one remote URL, or null when it has no two path segments. */
export function repoOf(url: string): string | null {
  let path = url.trim();
  // "git@github.com:acme/shop.git" (also a Windows path like C:\x\acme\shop.git, which ends the same way)
  const scp = /^(?:[^/@\s]+@)?[^:/\s]+:(?!\/\/)(.+)$/.exec(path);
  if (scp) path = scp[1];
  else path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, ""); // "https://host/", "ssh://git@host/"
  path = path.replace(/[?#].*$/, "").replace(/\\/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
}

/** The owner/name of every remote in `git remote -v` output. */
export function remoteRepos(remotesText: string): string[] {
  const out = new Set<string>();
  for (const line of remotesText.split("\n")) {
    // "origin  https://github.com/acme/shop.git (fetch)". A local path may hold spaces, so the URL is
    // everything between the remote's name and the "(fetch)" or "(push)" at the end. A partial clone
    // adds its filter after that: "(fetch) [blob:none]".
    const url = /^\S+\s+(.+?)(?:\s+\((?:fetch|push)\)(?:\s+\[[^\]]*\])?)?$/.exec(line.trim())?.[1];
    const repo = url ? repoOf(url) : null;
    if (repo) out.add(repo);
  }
  return [...out];
}

/** True when one of the remotes is exactly `ownerName` ("acme/shop"), ignoring case. */
export function matchesRepo(remotesText: string, ownerName: string | undefined): boolean {
  const want = (ownerName ?? "").trim().replace(/\.git$/i, "").toLowerCase();
  return want.includes("/") && remoteRepos(remotesText).includes(want);
}

/**
 * True when the remotes name the team's project: `project.repo`, or `project.remotePattern` when
 * that is an owner/name of its own (an extra name for a fork or mirror). A pattern without a slash
 * is the old substring setting and no longer counts.
 */
export function matchesProject(remotesText: string, config: Pick<Config, "project">): boolean {
  return matchesRepo(remotesText, config.project.repo) || matchesRepo(remotesText, config.project.remotePattern);
}

/** Is the git repository at `cwd` a clone of the team's project? */
export function isProjectRepo(cwd: string, config: Pick<Config, "project">): boolean {
  return matchesProject(gitSync(cwd, ["remote", "-v"], 1500) ?? "", config);
}

/**
 * The key under which a chat remembers whether a folder belongs to the project (`repos` in
 * state.json), so the hooks ask git once per chat and folder. The project is part of the key: an
 * answer is not reused for another project, and neither is one a chat remembered while remotes
 * were still matched by a piece of the name (those were keyed by the folder alone).
 */
export function folderKey(folder: string, config: Pick<Config, "project">): string {
  return `${config.project.repo.toLowerCase()} ${folder.replace(/\\/g, "/").toLowerCase()}`;
}
