import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, cpSync, readFileSync, existsSync, readdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init, repoFromRemote, teammateBlock, FINISH_QUESTION, type InitOptions } from "../src/init.ts";
import type { Runner } from "../src/setup.ts";
import { loadConfig, localStamp, codeRoot, notInitialised } from "../src/config.ts";
import { validateFile } from "../src/validate.ts";
import { fixture, sh, write, readText, TEMPLATE_CONFIG, type Fixture } from "./helpers.ts";

const quiet = () => {};
// The template as it ships, kept as fixtures: the files in the repository root change as soon as a
// team runs init there, and these tests must still pass in that team's brain.
const TEMPLATE_CORE = join(codeRoot, "tools", "test", "fixtures", "CORE.md");

/** No test may start the real gh: these stand in for a machine without it, and for one logged in as `login`. */
const noGh: Runner = async () => ({ ok: false, out: "", err: "", missing: true });
const ghAs = (login: string): Runner => async (cmd, args) =>
  cmd === "gh" ? { ok: true, out: args[0] === "api" ? `${login}\n` : "", err: "", missing: false } : { ok: false, out: "", err: "", missing: true };

/** A copy of the template in a plain folder (not a git repository). */
const templates: string[] = [];
after(() => {
  for (const dir of templates) rmSync(dir, { recursive: true, force: true });
});
function template(): string {
  const dir = mkdtempSync(join(tmpdir(), "unitas-init-"));
  templates.push(dir);
  cpSync(TEMPLATE_CONFIG, join(dir, "unitas.config.json"));
  cpSync(TEMPLATE_CORE, join(dir, "brain", "CORE.md"));
  return dir;
}

/**
 * A fresh brain the way a team gets it: a clone of their new repository with the template in it, the
 * template commit pushed. With `github`, origin is that repository's GitHub address, which git
 * quietly sends to the stand-in remote in the temp folder, so nothing leaves this machine.
 */
function freshBrain(f: Fixture, name: string, user: string, github?: string): string {
  const dir = f.clone(name, user);
  if (readText(dir, "unitas.config.json") !== readFileSync(TEMPLATE_CONFIG, "utf8").replace(/\r\n/g, "\n")) {
    cpSync(TEMPLATE_CONFIG, join(dir, "unitas.config.json"));
    cpSync(TEMPLATE_CORE, join(dir, "brain", "CORE.md"));
    sh(dir, "commit", "--quiet", "-am", "Unitas template");
    sh(dir, "push", "--quiet", "origin", "main");
  }
  if (github) onGitHub(dir, f, github);
  return dir;
}

/** Makes origin the GitHub address of `repo`, and has git send that address to the stand-in remote. */
function onGitHub(dir: string, f: Fixture, repo: string): void {
  sh(dir, "config", `url.${standIn(f)}.insteadOf`, `https://github.com/${repo}.git`);
  sh(dir, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
}
const standIn = (f: Fixture) => f.remote.replace(/\\/g, "/");

/** A home folder of its own for the setup that init's finish step runs. */
function homeIn(f: Fixture): string {
  const home = join(f.root, `home-${readdirSync(f.root).length}`);
  mkdirSync(home);
  return home;
}

const today = () => localStamp().slice(0, 10);

test("the fixtures are the template as it ships", (t) => {
  // Only the template itself can be compared: a team's brain has its own config and CORE in the root.
  const root = readFileSync(join(codeRoot, "unitas.config.json"), "utf8").replace(/\r\n/g, "\n");
  if (notInitialised(JSON.parse(root))) assert.equal(readFileSync(TEMPLATE_CONFIG, "utf8").replace(/\r\n/g, "\n"), root, "tools/test/fixtures/unitas.config.json is a copy of the root unitas.config.json");
  else t.diagnostic("this brain is set up: its unitas.config.json is its own");
  const core = readText(codeRoot, "brain/CORE.md");
  if (/^# Example Project: core facts$/m.test(core)) assert.equal(readFileSync(TEMPLATE_CORE, "utf8").replace(/\r\n/g, "\n"), core, "tools/test/fixtures/CORE.md is a copy of brain/CORE.md");
  assert.equal("remotePattern" in JSON.parse(readFileSync(TEMPLATE_CONFIG, "utf8")).project, false, "the template names no remotePattern");
});

test("repoFromRemote reads GitHub https and ssh remotes", () => {
  assert.equal(repoFromRemote("https://github.com/acme/team-brain.git"), "acme/team-brain");
  assert.equal(repoFromRemote("git@github.com:acme/team-brain.git"), "acme/team-brain");
  assert.equal(repoFromRemote("https://github.com/acme/team-brain"), "acme/team-brain");
  assert.equal(repoFromRemote("https://gitlab.com/acme/x.git"), null);
  assert.equal(repoFromRemote("ssh://git@github.com/acme/team-brain.git"), "acme/team-brain");
  assert.equal(repoFromRemote("/home/alice/acme/team-brain.git"), null, "a local folder is not a GitHub repository");
  assert.equal(repoFromRemote("https://notgithub.com/acme/team-brain.git"), null, "nor is a host that only ends the same way");
});

test("init fills in the config, names the project in CORE and creates a valid people page", async () => {
  const dir = template();
  const r = await init({ dir, project: "acme/shop", name: "Acme Shop", brain: "acme/shop-brain", user: "alice", userName: "Alice", github: "alice-gh", noPrompt: true, run: noGh, log: quiet });
  const config = JSON.parse(readFileSync(join(dir, "unitas.config.json"), "utf8"));
  assert.deepEqual(config.project, { name: "Acme Shop", repo: "acme/shop", defaultBranch: "main" }, "no remotePattern: the project is matched by its exact owner/name");
  assert.equal(config.brainRepo, "acme/shop-brain");
  assert.equal(config.caps.core, 6000, "the rest of the config is kept");
  assert.match(readFileSync(join(dir, "brain", "CORE.md"), "utf8"), /^# Acme Shop: core facts$/m);
  const page = readFileSync(join(dir, "brain", "people", "alice.md"), "utf8");
  assert.match(page, /^github: alice-gh$/m);
  assert.deepEqual(validateFile("brain/people/alice.md", page, { caps: loadConfig(dir).caps }), []);
  assert.equal(r.code, 0);
  assert.equal(r.committed, undefined, "without finish nothing is committed");
});

test("in a folder that is no git repository init says where the brain belongs, not how to commit here", async () => {
  const dir = template();
  const lines: string[] = [];
  await init({ dir, project: "acme/shop", brain: "acme/shop-brain", user: "alice", noPrompt: true, run: noGh, log: (s) => void lines.push(s) });
  const out = lines.join("\n");
  assert.match(out, /Next, on this machine: this folder is not a git repository of its own\. Create your brain repository on GitHub from the Unitas template, clone it, and run init in that clone\./);
  assert.doesNotMatch(out, /git -C|setup --user alice/, "no commands for a folder the brain can't live in");
  assert.ok(out.includes(teammateBlock("acme/shop-brain")));
});

test("the renamed CORE gets a History line, so the first push passes validation", async () => {
  const dir = template();
  const before = readFileSync(join(dir, "brain", "CORE.md"), "utf8");
  await init({ dir, project: "acme/shop", name: "Acme Shop", brain: "acme/shop-brain", noPrompt: true, run: noGh, log: quiet });
  const after = readFileSync(join(dir, "brain", "CORE.md"), "utf8");
  // What `validate --base HEAD~1` does on the push: the new file against the one from before.
  assert.deepEqual(validateFile("brain/CORE.md", after, { caps: loadConfig(dir).caps, old: before }), []);
  assert.equal(after.trimEnd().split("\n").pop(), `- ${today()} · Unitas · Set up for Acme Shop`, "the new line closes the History section");
  assert.equal(after.replace(/^# Acme Shop: core facts$/m, "# Example Project: core facts").replace(`- ${today()} · Unitas · Set up for Acme Shop\n`, ""), before, "nothing else in CORE changed");

  // A second run finds the title already changed and adds no second line.
  await init({ dir, project: "acme/shop", name: "Acme Shop", brain: "acme/shop-brain", noPrompt: true, run: noGh, log: quiet });
  assert.equal(readFileSync(join(dir, "brain", "CORE.md"), "utf8"), after);
});

test("a project name is put into CORE as it is, even one that looks like a replacement pattern", async () => {
  const dir = template();
  await init({ dir, project: "acme/shop", name: "Cash $& Carry $1", brain: "acme/shop-brain", noPrompt: true, run: noGh, log: quiet });
  const core = readFileSync(join(dir, "brain", "CORE.md"), "utf8");
  assert.match(core, /^# Cash \$& Carry \$1: core facts$/m);
  assert.ok(core.includes(`- ${today()} · Unitas · Set up for Cash $& Carry $1`));
});

test("an old remotePattern is dropped, unless someone set it to an owner/name of its own", async () => {
  const old = template();
  const config = JSON.parse(readFileSync(join(old, "unitas.config.json"), "utf8"));
  config.project.remotePattern = "your-project"; // what the template shipped with before
  writeFileSync(join(old, "unitas.config.json"), JSON.stringify(config, null, 2) + "\n");
  await init({ dir: old, project: "acme/shop", brain: "acme/shop-brain", noPrompt: true, run: noGh, log: quiet });
  assert.equal("remotePattern" in JSON.parse(readFileSync(join(old, "unitas.config.json"), "utf8")).project, false);

  const fork = template();
  config.project.remotePattern = "acme-mirror/shop";
  writeFileSync(join(fork, "unitas.config.json"), JSON.stringify(config, null, 2) + "\n");
  await init({ dir: fork, project: "acme/shop", brain: "acme/shop-brain", noPrompt: true, run: noGh, log: quiet });
  assert.equal(JSON.parse(readFileSync(join(fork, "unitas.config.json"), "utf8")).project.remotePattern, "acme-mirror/shop");
});

test("init refuses bad input without asking when it can't prompt", async () => {
  const dir = template();
  await assert.rejects(init({ dir, noPrompt: true, run: noGh, log: quiet }), /owner\/name/);
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/shop", noPrompt: true, run: noGh, log: quiet }), /two different/);
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/b", user: "Not Valid", noPrompt: true, run: noGh, log: quiet }), /valid brain ID/);
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/b", user: "bob", github: "not a login", noPrompt: true, run: noGh, log: quiet }), /isn't a GitHub login/);
  assert.ok(!existsSync(join(dir, "brain", "people")), "nothing was written");
});

test("init asks only for what it can't find out, and takes the defaults on an empty answer", async () => {
  const dir = template();
  const asked: string[] = [];
  const answers: Record<string, string> = { "Project repo on GitHub (owner/name)": "acme/shop", "This brain repo on GitHub (owner/name)": "acme/shop-brain", "Your brain ID (lowercase, e.g. alice), empty to skip": "bob" };
  await init({ dir, run: noGh, log: quiet, prompt: async (q) => { asked.push(q); return answers[q] ?? ""; } });
  // No question about the branch (main), and none about committing: this folder is no git repository.
  assert.deepEqual(asked, ["Project repo on GitHub (owner/name)", "Project name", "This brain repo on GitHub (owner/name)", "Your brain ID (lowercase, e.g. alice), empty to skip", "Your name", "Your GitHub login (for auto-merge), empty to skip"]);
  const config = JSON.parse(readFileSync(join(dir, "unitas.config.json"), "utf8"));
  assert.equal(config.project.name, "shop", "the repo name is the default project name");
  assert.equal(config.project.defaultBranch, "main");
  const page = readFileSync(join(dir, "brain", "people", "bob.md"), "utf8");
  assert.match(page, /^name: "Bob"$/m);
  assert.doesNotMatch(page, /^github:/m, "no login given, no github line");
  assert.deepEqual(validateFile("brain/people/bob.md", page, { caps: loadConfig(dir).caps }), []);

  const other = template();
  await init({ dir: other, project: "acme/shop", brain: "acme/shop-brain", branch: "develop", noPrompt: true, run: noGh, log: quiet });
  assert.equal(JSON.parse(readFileSync(join(other, "unitas.config.json"), "utf8")).project.defaultBranch, "develop", "--branch still sets another one");
});

test("in a clone the brain repo comes from origin and the GitHub login from gh, underscore included", async () => {
  const f = fixture();
  try {
    const dir = freshBrain(f, "zoe", "zoe", "acme/team-brain");
    const head = sh(dir, "rev-parse", "HEAD");
    const asked: string[] = [];
    const answers: Record<string, string> = { "Project repo on GitHub (owner/name)": "acme/shop", "Your brain ID (lowercase, e.g. alice), empty to skip": "zoe", [FINISH_QUESTION]: "n" };
    const lines: string[] = [];
    const r = await init({ dir, run: ghAs("zoe_acme"), home: homeIn(f), log: (s) => void lines.push(s), prompt: async (q) => { asked.push(q); return answers[q] ?? ""; } });
    assert.deepEqual(asked, ["Project repo on GitHub (owner/name)", "Project name", "Your brain ID (lowercase, e.g. alice), empty to skip", "Your name", FINISH_QUESTION]);
    assert.equal(loadConfig(dir).brainRepo, "acme/team-brain");
    // Company-managed GitHub accounts carry an underscore.
    assert.match(readText(dir, "brain/people/zoe.md"), /^github: zoe_acme$/m);
    assert.match(lines.join("\n"), /brain\/people\/zoe\.md created with the GitHub login zoe_acme \(from the GitHub CLI\)/);

    // The answer was no: nothing is committed, and the commands to do it by hand are shown.
    assert.equal(sh(dir, "rev-parse", "HEAD"), head);
    assert.equal(r.committed, undefined);
    const out = lines.join("\n");
    assert.ok(out.includes(`git -C "${dir.replace(/\\/g, "/")}" add unitas.config.json brain/CORE.md brain/people/zoe.md`));
    assert.ok(out.includes('commit -m "Set up Unitas" -m "Brain-Agent: zoe"'), "the commit by hand carries the trailer too");
    assert.ok(out.includes(`node "${dir.replace(/\\/g, "/")}/tools/unitas.mjs" setup --user zoe`));
    assert.ok(out.includes(teammateBlock("acme/team-brain")));
  } finally {
    f.cleanup();
  }
});

test("a login typed with an underscore is accepted", async () => {
  const dir = template();
  await init({ dir, project: "acme/shop", brain: "acme/shop-brain", user: "dana", github: "dana_acme", noPrompt: true, run: noGh, log: quiet });
  assert.match(readFileSync(join(dir, "brain", "people", "dana.md"), "utf8"), /^github: dana_acme$/m);
});

test("init refuses names that would break the people page or signatures", async () => {
  const dir = template();
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/b", user: "bob", userName: 'Bob "B"', noPrompt: true, run: noGh, log: quiet }), /can't contain quotes/);
  await assert.rejects(init({ dir, project: "acme/shop", name: "Shop · v2", brain: "acme/b", noPrompt: true, run: noGh, log: quiet }), /can't contain/);
  assert.match(readFileSync(join(dir, "unitas.config.json"), "utf8"), /your-org\/your-project/, "the config wasn't touched");
});

test("the lines for teammates carry the real addresses", () => {
  assert.equal(
    teammateBlock("acme/team-brain"),
    [
      "For each teammate:",
      "  1. Give them access to the brain repo (they accept the invitation GitHub sends): https://github.com/acme/team-brain/settings/access",
      "  2. They run these two lines in the folder that holds the project, with their own brain ID (lowercase, like alice) in place of THEIR-ID:",
      "       git clone https://github.com/acme/team-brain.git",
      "       node team-brain/tools/unitas.mjs setup --user THEIR-ID",
      "     Or they paste this sentence into their coding agent:",
      "       Clone https://github.com/acme/team-brain next to this project and run its Unitas setup for the brain ID THEIR-ID: node team-brain/tools/unitas.mjs setup --user THEIR-ID",
    ].join("\n"),
  );
});

test("finish in a clone of the brain: one commit of init's files, pushed, and this machine set up", async () => {
  const f = fixture();
  try {
    const dir = freshBrain(f, "zoe", "zoe", "acme/team-brain");
    // Something the person was in the middle of: it is none of init's business.
    write(dir, "brain/glossary.md", readText(dir, "brain/glossary.md") + "- **Draft**: not ready.\n");
    const home = homeIn(f);
    write(home, ".codex/AGENTS.md", "# Mine\n");
    const lines: string[] = [];
    const opts: InitOptions = { dir, project: "acme/shop", name: "Acme Shop", user: "zoe", userName: "Zoe", noPrompt: true, finish: true, home, run: ghAs("zoe-gh"), onPath: () => false, log: (s) => void lines.push(s) };
    const r = await init(opts);
    assert.deepEqual({ committed: r.committed, pushed: r.pushed, code: r.code }, { committed: true, pushed: true, code: 0 });

    // On the stand-in for GitHub: one new commit, signed, with exactly init's three files.
    assert.equal(sh(f.remote, "log", "-1", "--format=%s|%(trailers:key=Brain-Agent,valueonly,separator=)", "main").trim(), "zoe: Set up Unitas for Acme Shop|zoe");
    assert.deepEqual(sh(f.remote, "show", "--name-only", "--format=", "main").trim().split("\n"), ["brain/CORE.md", "brain/people/zoe.md", "unitas.config.json"]);
    assert.equal(sh(dir, "rev-list", "--count", "origin/main..HEAD").trim(), "0", "nothing is left unpushed");
    assert.deepEqual(sh(dir, "status", "--porcelain").split("\n").filter(Boolean), [" M brain/glossary.md"], "the unrelated edit is still just an edit");

    // The checks that run on that push (validate --base HEAD~1) pass for every brain file in it.
    const caps = loadConfig(dir).caps;
    for (const path of ["brain/CORE.md", "brain/people/zoe.md"]) {
      let old: string | undefined;
      try { old = sh(dir, "show", `HEAD~1:${path}`); } catch { /* new in this commit */ }
      assert.deepEqual(validateFile(path, sh(dir, "show", `HEAD:${path}`), { caps, old }), [], path);
    }

    // Setup ran for zoe, in this clone, on the machine init was given.
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".unitas", "setup.json"), "utf8")), { user: "zoe", dir, project: "acme/shop", brain: "acme/team-brain" });
    assert.ok(readFileSync(join(home, ".codex", "AGENTS.md"), "utf8").includes("## Unitas team brain for acme/shop"));
    const out = lines.join("\n");
    assert.match(out, /✓ committed: zoe: Set up Unitas for Acme Shop/);
    assert.match(out, /✓ pushed to https:\/\/github\.com\/acme\/team-brain/);
    assert.match(out, /Unitas setup for "zoe"/);
    assert.ok(out.trimEnd().endsWith("Optional extras (the Discord feed, the nightly checks, the bot) are in the README."));
    assert.ok(out.indexOf(teammateBlock("acme/team-brain")) > out.indexOf("Unitas setup for"), "the lines for teammates come last, after the setup");

    // Running it again changes nothing on main.
    const head = sh(f.remote, "rev-parse", "main");
    const again = await init({ ...opts, log: quiet });
    assert.deepEqual({ committed: again.committed, pushed: again.pushed, code: again.code }, { committed: false, pushed: true, code: 0 });
    assert.equal(sh(f.remote, "rev-parse", "main"), head);
  } finally {
    f.cleanup();
  }
});

test("finish in a clone of something else commits but does not push, and says how to", async () => {
  const f = fixture();
  try {
    // Origin is a folder on this machine: not the brain repo on GitHub that the config names.
    const dir = freshBrain(f, "zoe", "zoe");
    const before = sh(f.remote, "rev-parse", "main");
    const home = homeIn(f);
    const lines: string[] = [];
    const r = await init({ dir, project: "acme/shop", brain: "acme/team-brain", user: "zoe", noPrompt: true, finish: true, home, run: ghAs("zoe-gh"), log: (s) => void lines.push(s) });
    assert.deepEqual({ committed: r.committed, pushed: r.pushed, code: r.code }, { committed: true, pushed: false, code: 1 });
    assert.equal(sh(f.remote, "rev-parse", "main"), before, "nothing was pushed");
    assert.equal(sh(dir, "log", "-1", "--format=%s").trim(), "zoe: Set up Unitas for shop", "the commit is made");
    const out = lines.join("\n");
    const shown = dir.replace(/\\/g, "/");
    assert.ok(out.includes(`  ! not pushed: this clone's origin is ${f.remote}, not github.com/acme/team-brain, and init pushes only to the brain repo named in unitas.config.json.`), out);
    assert.ok(out.includes(`      git -C "${shown}" push origin HEAD:main`), "the exact command is shown");
    assert.ok(out.includes(`      git -C "${shown}" remote set-url origin https://github.com/acme/team-brain.git`));
    assert.ok(existsSync(join(home, ".unitas", "setup.json")), "this machine is set up all the same");

    // The same for a clone of another repository on GitHub, here the public template itself.
    const other = freshBrain(f, "yuri", "yuri", "unitas-project/unitas");
    const r2 = await init({ dir: other, project: "acme/shop", brain: "acme/team-brain", user: "yuri", noPrompt: true, finish: true, home: homeIn(f), run: ghAs("yuri-gh"), log: quiet });
    assert.deepEqual({ committed: r2.committed, pushed: r2.pushed, code: r2.code }, { committed: true, pushed: false, code: 1 });
    assert.equal(sh(f.remote, "rev-parse", "main"), before);

    // A name and password written into the address are not repeated on the screen.
    const keyed = freshBrain(f, "wanda", "wanda");
    sh(keyed, "remote", "set-url", "origin", "https://wanda:s3cret-t0ken@git.example.com/acme/team-brain.git");
    const lines2: string[] = [];
    await init({ dir: keyed, project: "acme/shop", brain: "acme/team-brain", user: "wanda", noPrompt: true, finish: true, home: homeIn(f), run: ghAs("wanda-gh"), log: (s) => void lines2.push(s) });
    assert.match(lines2.join("\n"), /this clone's origin is https:\/\/git\.example\.com\/acme\/team-brain\.git, not github\.com\/acme\/team-brain/);
    assert.doesNotMatch(lines2.join("\n"), /s3cret|wanda:s|wanda@/);

    // And a clone without any origin gets the two lines that give it one.
    const alone = freshBrain(f, "xena", "xena");
    sh(alone, "remote", "remove", "origin");
    const lines3: string[] = [];
    const r3 = await init({ dir: alone, project: "acme/shop", brain: "acme/team-brain", noPrompt: true, finish: true, home: homeIn(f), run: noGh, log: (s) => void lines3.push(s) });
    assert.deepEqual({ committed: r3.committed, pushed: r3.pushed, code: r3.code }, { committed: true, pushed: false, code: 1 });
    assert.match(lines3.join("\n"), /! not pushed: this clone has no "origin" remote/);
    assert.ok(lines3.join("\n").includes(`remote add origin https://github.com/acme/team-brain.git`));
    // No brain ID was given: the commit has no trailer, and setup is left for the person.
    assert.equal(sh(alone, "log", "-1", "--format=%s|%(trailers:key=Brain-Agent,valueonly,separator=)").trim(), "Set up Unitas for shop|");
    assert.match(lines3.join("\n"), /this machine was not set up, because init was given no brain ID\. Run: node ".*\/tools\/unitas\.mjs" setup --user YOUR-ID/);
  } finally {
    f.cleanup();
  }
});

test("finish when GitHub can't be reached: the commit waits in the clone and the machine is set up all the same", async () => {
  const f = fixture();
  try {
    const dir = freshBrain(f, "zoe", "zoe", "acme/team-brain");
    // Nothing listens on port 1 of this machine: git fails the way it does without a network.
    sh(dir, "config", "--unset", `url.${standIn(f)}.insteadOf`);
    sh(dir, "config", "url.http://127.0.0.1:1/acme/team-brain.git.insteadOf", "https://github.com/acme/team-brain.git");
    const home = homeIn(f);
    const lines: string[] = [];
    const r = await init({ dir, project: "acme/shop", user: "zoe", noPrompt: true, finish: true, home, run: ghAs("zoe-gh"), log: (s) => void lines.push(s) });
    assert.deepEqual({ committed: r.committed, pushed: r.pushed, code: r.code }, { committed: true, pushed: false, code: 1 });
    assert.ok(lines.includes(`  ! not pushed: GitHub couldn't be reached. Nothing is lost; push it later with: git -C "${dir.replace(/\\/g, "/")}" push origin HEAD:main`), lines.join("\n"));
    assert.equal(sh(dir, "rev-list", "--count", "origin/main..HEAD").trim(), "1");
    assert.equal(JSON.parse(readFileSync(join(home, ".unitas", "setup.json"), "utf8")).user, "zoe");
  } finally {
    f.cleanup();
  }
});

test("finish when GitHub refuses the push: one line says why, and the machine is set up all the same", { skip: process.platform === "win32" && "needs a shell hook on the stand-in remote" }, async () => {
  const f = fixture();
  try {
    const dir = freshBrain(f, "zoe", "zoe", "acme/team-brain");
    const before = sh(f.remote, "rev-parse", "main");
    // What GitHub answers when main is protected.
    writeFileSync(join(f.remote, "hooks", "pre-receive"), '#!/bin/sh\necho "error: GH006: Protected branch update failed for refs/heads/main." >&2\nexit 1\n');
    chmodSync(join(f.remote, "hooks", "pre-receive"), 0o755);
    const home = homeIn(f);
    const lines: string[] = [];
    const r = await init({ dir, project: "acme/shop", user: "zoe", noPrompt: true, finish: true, home, run: ghAs("zoe-gh"), log: (s) => void lines.push(s) });
    assert.deepEqual({ committed: r.committed, pushed: r.pushed, code: r.code }, { committed: true, pushed: false, code: 1 });
    const said = lines.filter((l) => l.startsWith("  ! not pushed"));
    assert.equal(said.length, 1);
    assert.match(said[0], /^  ! not pushed: GitHub refused the push because the main branch of acme\/team-brain is protected\./);
    assert.ok(!said[0].includes("\n"), "one line");
    assert.equal(sh(f.remote, "rev-parse", "main"), before);
    assert.ok(existsSync(join(home, ".unitas", "setup.json")));
  } finally {
    f.cleanup();
  }
});

test("finish checks first and changes nothing when it can't commit", async () => {
  const plain = template();
  await assert.rejects(init({ dir: plain, project: "acme/shop", brain: "acme/shop-brain", noPrompt: true, finish: true, run: noGh, log: quiet }), /nothing was changed: this folder is not a git repository of its own/);
  assert.match(readFileSync(join(plain, "unitas.config.json"), "utf8"), /your-org\/your-project/);

  const f = fixture();
  try {
    const side = freshBrain(f, "side", "zoe", "acme/team-brain");
    sh(side, "checkout", "--quiet", "-b", "experiment");
    await assert.rejects(init({ dir: side, project: "acme/shop", noPrompt: true, finish: true, home: homeIn(f), log: quiet }), /this clone is on branch "experiment", and Unitas keeps the brain on main/);

    // git has no name for this person: the two lines to run are shown before anything is written.
    const nameless = freshBrain(f, "nameless", "zoe", "acme/team-brain");
    sh(nameless, "config", "user.name", "");
    sh(nameless, "config", "user.email", "");
    await assert.rejects(init({ dir: nameless, project: "acme/shop", user: "zoe", noPrompt: true, finish: true, home: homeIn(f), log: quiet }), /git doesn't know who you are yet[\s\S]*git config --global user\.name "Your Name"[\s\S]*git config --global user\.email/);
    for (const dir of [side, nameless]) {
      assert.equal(sh(dir, "status", "--porcelain").trim(), "", "no file was touched");
      assert.ok(!existsSync(join(dir, "brain", "people", "zoe.md")));
    }
    assert.equal(sh(f.remote, "rev-list", "--count", "main").trim(), "2", "the seed and the template, nothing else");
  } finally {
    f.cleanup();
  }
});

test("asked at the end, an empty answer means yes; and a later run finishes what an earlier one left", async () => {
  const f = fixture();
  try {
    const dir = freshBrain(f, "zoe", "zoe", "acme/team-brain");
    // First the way a coding agent runs it: every value given, nobody to ask, so nothing is committed.
    const first = await init({ dir, project: "acme/shop", name: "Acme Shop", user: "zoe", noPrompt: true, home: homeIn(f), run: ghAs("zoe-gh"), log: quiet });
    assert.equal(first.committed, undefined);
    assert.equal(sh(f.remote, "rev-list", "--count", "main").trim(), "2");

    // Then the person runs it in a terminal and just presses Enter at the last question.
    const asked: string[] = [];
    const home = homeIn(f);
    const r = await init({ dir, project: "acme/shop", name: "Acme Shop", user: "zoe", finish: false, home, run: ghAs("zoe-gh"), log: quiet, prompt: async (q) => { asked.push(q); return ""; } });
    assert.deepEqual(asked, [FINISH_QUESTION], "the people page is there, so its questions are not asked again; finish: false still asks a person");
    assert.deepEqual({ committed: r.committed, pushed: r.pushed, code: r.code }, { committed: true, pushed: true, code: 0 });
    assert.deepEqual(sh(f.remote, "show", "--name-only", "--format=", "main").trim().split("\n"), ["brain/CORE.md", "brain/people/zoe.md", "unitas.config.json"], "also what the first run wrote");
    assert.equal(sh(dir, "status", "--porcelain").trim(), "");
    assert.equal(JSON.parse(readFileSync(join(home, ".unitas", "setup.json"), "utf8")).user, "zoe");
  } finally {
    f.cleanup();
  }
});

test("on a brain that is already set up, a new run never takes someone's CORE edit to main", async () => {
  const f = fixture();
  try {
    // The fixture brain is set up for acme/shop. A teammate joins by running init in their clone.
    const dir = f.clone("yuri", "yuri");
    onGitHub(dir, f, "acme/team-brain");
    write(dir, "brain/CORE.md", readText(dir, "brain/CORE.md").replace("## History", "- A fact that still needs a review.\n\n## History"));
    const r = await init({ dir, project: "acme/shop", name: "Acme Shop", user: "yuri", noPrompt: true, finish: true, home: homeIn(f), run: ghAs("yuri-gh"), log: quiet });
    assert.deepEqual({ committed: r.committed, pushed: r.pushed }, { committed: true, pushed: true });
    assert.deepEqual(sh(f.remote, "show", "--name-only", "--format=", "main").trim().split("\n"), ["brain/people/yuri.md"], "only the new people page");
    assert.deepEqual(sh(dir, "status", "--porcelain").split("\n").filter(Boolean), [" M brain/CORE.md"], "the CORE edit still waits for a save and a review");
  } finally {
    f.cleanup();
  }
});
