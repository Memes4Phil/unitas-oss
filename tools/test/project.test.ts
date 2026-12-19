// Which repository is this? The brief, the topics and the reminder belong in the team's project
// only, so remotes are compared by their exact owner/name. These tests hold the URL shapes git
// really prints and the look-alike names that used to match by a piece of the name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { repoOf, remoteRepos, matchesRepo, matchesProject, isProjectRepo, folderKey } from "../src/project.ts";

const project = (repo: string, remotePattern?: string) => ({ project: { name: "Acme Shop", repo, remotePattern, defaultBranch: "main" } });

/** `git remote -v` output for one remote, the way git prints it (a tab after the name). */
const remote = (url: string, name = "origin") => `${name}\t${url} (fetch)\n${name}\t${url} (push)\n`;

test("the owner/name is read from every URL shape git accepts", () => {
  const shapes: [string, string][] = [
    ["https://github.com/acme/shop.git", "acme/shop"],
    ["https://github.com/acme/shop", "acme/shop"],
    ["https://github.com/acme/shop/", "acme/shop"],
    ["https://github.com/acme/shop.git/", "acme/shop"],
    ["http://git.example.com:8080/acme/shop.git", "acme/shop"],
    ["git@github.com:acme/shop.git", "acme/shop"], // scp-like
    ["git@github.com:acme/shop", "acme/shop"],
    ["github.com:acme/shop.git", "acme/shop"], // scp-like without a user
    ["git@github.com:/acme/shop.git", "acme/shop"],
    ["ssh://git@github.com/acme/shop.git", "acme/shop"],
    ["ssh://git@github.com:2222/acme/shop.git", "acme/shop"],
    ["git://github.com/acme/shop.git", "acme/shop"],
    ["git+ssh://git@github.com/acme/shop", "acme/shop"],
    // Credentials in the URL are not part of the name (and a token there must not confuse it).
    ["https://dave:s3cret@github.com/acme/shop.git", "acme/shop"],
    ["https://x-access-token:ghp_abc123@github.com/acme/shop", "acme/shop"],
    // Upper case, as GitHub shows a name, is the same repository.
    ["https://github.com/Acme/Shop.git", "acme/shop"],
    ["git@github.com:ACME/SHOP.GIT", "acme/shop"],
    // A subgroup or a longer path: the last two segments count.
    ["https://gitlab.example.com/team/acme/shop.git", "acme/shop"],
    // Local clones: POSIX paths, file URLs, Windows paths with either slash, a network share.
    ["/srv/git/acme/shop.git", "acme/shop"],
    ["/home/dave/code/acme/shop", "acme/shop"],
    ["../acme/shop", "acme/shop"],
    ["file:///srv/git/acme/shop.git", "acme/shop"],
    ["C:\\Users\\dave\\code\\acme\\shop", "acme/shop"],
    ["C:\\git\\acme\\shop.git", "acme/shop"],
    ["C:/git/acme/shop.git", "acme/shop"],
    ["\\\\fileserver\\git\\acme\\shop.git", "acme/shop"],
    ["  https://github.com/acme/shop.git  ", "acme/shop"],
  ];
  for (const [url, want] of shapes) assert.equal(repoOf(url), want, url);
});

test("a URL without an owner and a name has no repository", () => {
  for (const url of ["", "shop", "shop.git", "https://github.com/shop", "git@github.com:shop.git", "https://github.com/", "/"])
    assert.equal(repoOf(url), null, JSON.stringify(url));
});

test("remotes are read from real `git remote -v` output", () => {
  const text = [
    "origin\tgit@github.com:acme/shop.git (fetch)",
    "origin\tgit@github.com:acme/shop.git (push)",
    "fork\thttps://github.com/dave/shop.git (fetch)",
    "fork\thttps://github.com/dave/shop.git (push)",
    // A partial clone shows its filter after "(fetch)".
    "big\thttps://github.com/acme/monorepo.git (fetch) [blob:none]",
    "big\tssh://git@github.com/acme/monorepo-push.git (push)",
    // A local path may hold spaces.
    "backup\t/mnt/My Backups/acme/shop-backup (fetch)",
    "backup\t/mnt/My Backups/acme/shop-backup (push)",
    "",
  ].join("\n");
  assert.deepEqual(remoteRepos(text), ["acme/shop", "dave/shop", "acme/monorepo", "acme/monorepo-push", "acme/shop-backup"]);
  assert.deepEqual(remoteRepos(text.replace(/\n/g, "\r\n")), remoteRepos(text), "Windows line ends");
  assert.deepEqual(remoteRepos(""), []);
  assert.deepEqual(remoteRepos("origin\n"), [], "a remote without a URL");
});

test("a repository matches only by its exact owner/name, never by a piece of it", () => {
  assert.ok(matchesRepo(remote("https://github.com/acme/shop.git"), "acme/shop"));
  assert.ok(matchesRepo(remote("git@github.com:Acme/Shop.git"), "acme/shop"), "case is ignored");
  assert.ok(matchesRepo(remote("https://github.com/acme/shop"), "Acme/Shop.git"), "also in the wanted name");
  assert.ok(matchesRepo(remote("https://github.com/dave/fork.git") + remote("git@github.com:acme/shop.git", "upstream"), "acme/shop"), "any remote counts");

  // Every one of these contains "shop", and most contain "acme/shop": none is the project.
  const lookAlikes = [
    "https://github.com/someone-else/shopify-theme.git",
    "https://github.com/otherclient/workshop-booking.git",
    "https://github.com/acme/shop-v2.git",
    "https://github.com/acme/shopify.git",
    "https://github.com/acme/workshop.git",
    "https://github.com/acme/shop.github.io",
    "https://github.com/notacme/shop.git",
    "https://github.com/acme-labs/shop.git",
    "https://github.com/shop/acme.git",
    "git@github.com:dave/acme-shop.git",
    "https://github.com/dave/shop.git",
    "https://acme.example.com/shop.git",
    "https://github.com/acme/shop/issues.git",
  ];
  for (const url of lookAlikes) assert.equal(matchesRepo(remote(url), "acme/shop"), false, url);

  assert.equal(matchesRepo(remote("https://github.com/acme/shop.git"), undefined), false);
  assert.equal(matchesRepo(remote("https://github.com/acme/shop.git"), ""), false);
  assert.equal(matchesRepo("", "acme/shop"), false, "no remotes at all");
});

test("remotePattern counts only as a second owner/name; the old bare name is ignored", () => {
  const fork = remote("git@github.com:dave/shop-fork.git");
  assert.equal(matchesProject(fork, project("acme/shop")), false);
  assert.ok(matchesProject(fork, project("acme/shop", "dave/shop-fork")), "an explicit extra owner/name for a fork or mirror");
  assert.ok(matchesProject(remote("https://github.com/acme/shop.git"), project("acme/shop", "dave/shop-fork")), "the project itself still matches");

  // What init used to write: the bare repo name, matched as a piece of the remote.
  const alike = remote("https://github.com/someone-else/shopify-theme.git");
  assert.equal(matchesProject(alike, project("acme/shop", "shop")), false);
  assert.equal(matchesProject(remote("https://github.com/dave/shop.git"), project("acme/shop", "shop")), false, "not even a repo with exactly that name");
  assert.ok(matchesProject(remote("https://github.com/acme/shop.git"), project("acme/shop", "shop")), "a brain with the old setting keeps its project");
  // With a slash it is exact as well, never a piece.
  assert.equal(matchesProject(remote("https://github.com/someone-else/shopify-theme.git"), project("acme/shop", "someone-else/shop")), false);
  assert.equal(matchesProject(alike, project("acme/shop", "")), false);
});

test("isProjectRepo asks git in the folder, and a folder without the remote is not the project", () => {
  const root = mkdtempSync(join(tmpdir(), "unitas-project-"));
  try {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
    const init = (name: string, ...remotes: [string, string][]) => {
      const dir = join(root, name);
      execFileSync("git", ["init", "--quiet", dir]);
      for (const [remoteName, url] of remotes) git(dir, "remote", "add", remoteName, url);
      return dir;
    };
    const config = project("acme/shop", "shop");

    const shop = init("shop", ["origin", "git@github.com:acme/shop.git"]);
    assert.equal(isProjectRepo(shop, config), true);
    mkdirSync(join(shop, "backend", "src"), { recursive: true });
    assert.equal(isProjectRepo(join(shop, "backend", "src"), config), true, "a folder inside the project");

    const fork = init("fork", ["origin", "https://github.com/dave/shop.git"], ["upstream", "https://github.com/acme/shop.git"]);
    assert.equal(isProjectRepo(fork, config), true, "a fork with the team's repo as a second remote");
    assert.equal(isProjectRepo(init("fork-only", ["origin", "https://github.com/dave/shop.git"]), config), false, "a fork without it");

    assert.equal(isProjectRepo(init("alike", ["origin", "https://github.com/someone-else/shopify-theme.git"]), config), false);
    assert.equal(isProjectRepo(init("no-remote"), config), false);

    // A partial clone: a current git prints "(fetch) [blob:none]" for it. Only the fetch line names
    // the project here, so the filter must not hide it.
    const partial = init("partial", ["origin", "https://github.com/acme/shop.git"]);
    git(partial, "config", "remote.origin.promisor", "true");
    git(partial, "config", "remote.origin.partialclonefilter", "blob:none");
    git(partial, "remote", "set-url", "--push", "origin", "https://github.com/dave/shop.git");
    assert.equal(isProjectRepo(partial, config), true);

    const plain = join(root, "not-a-repo");
    mkdirSync(plain);
    assert.equal(isProjectRepo(plain, config), false, "a folder that is no git repository");
    assert.equal(isProjectRepo(join(root, "does-not-exist"), config), false, "a folder that isn't there");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("what a chat remembers about a folder is kept per project", () => {
  const shop = project("Acme/Shop");
  assert.equal(folderKey("C:\\Users\\Dave\\code\\Shop", shop), "acme/shop c:/users/dave/code/shop");
  assert.equal(folderKey("/home/dave/code/shop", shop), "acme/shop /home/dave/code/shop");
  // Another project, or an answer stored under the folder alone (as before), is a different key.
  assert.notEqual(folderKey("/home/dave/code/shop", project("acme/api")), folderKey("/home/dave/code/shop", shop));
  assert.notEqual(folderKey("/home/dave/code/shop", shop), "/home/dave/code/shop");
});
