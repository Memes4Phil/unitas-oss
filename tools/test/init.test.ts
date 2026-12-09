import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init, repoFromRemote } from "../src/init.ts";
import { codeRoot } from "../src/config.ts";
import { validateFile } from "../src/validate.ts";
import { loadConfig } from "../src/config.ts";

const quiet = () => {};

function template(): string {
  const dir = mkdtempSync(join(tmpdir(), "unitas-init-"));
  cpSync(join(codeRoot, "unitas.config.json"), join(dir, "unitas.config.json"));
  cpSync(join(codeRoot, "brain", "CORE.md"), join(dir, "brain", "CORE.md"));
  return dir;
}

test("repoFromRemote reads GitHub https and ssh remotes", () => {
  assert.equal(repoFromRemote("https://github.com/acme/team-brain.git"), "acme/team-brain");
  assert.equal(repoFromRemote("git@github.com:acme/team-brain.git"), "acme/team-brain");
  assert.equal(repoFromRemote("https://github.com/acme/team-brain"), "acme/team-brain");
  assert.equal(repoFromRemote("https://gitlab.com/acme/x.git"), null);
});

test("init fills in the config, names the project in CORE and creates a valid people page", async () => {
  const dir = template();
  await init({ dir, project: "acme/shop", name: "Acme Shop", brain: "acme/shop-brain", user: "alice", userName: "Alice", github: "alice-gh", noPrompt: true, log: quiet });
  const config = JSON.parse(readFileSync(join(dir, "unitas.config.json"), "utf8"));
  assert.deepEqual(config.project, { name: "Acme Shop", repo: "acme/shop", remotePattern: "shop", defaultBranch: "main" });
  assert.equal(config.brainRepo, "acme/shop-brain");
  assert.equal(config.caps.core, 6000, "the rest of the config is kept");
  assert.match(readFileSync(join(dir, "brain", "CORE.md"), "utf8"), /^# Acme Shop: core facts$/m);
  const page = readFileSync(join(dir, "brain", "people", "alice.md"), "utf8");
  assert.match(page, /^github: alice-gh$/m);
  assert.deepEqual(validateFile("brain/people/alice.md", page, { caps: loadConfig(dir).caps }), []);
});

test("init refuses bad input without asking when it can't prompt", async () => {
  const dir = template();
  await assert.rejects(init({ dir, noPrompt: true, log: quiet }), /owner\/name/);
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/shop", noPrompt: true, log: quiet }), /two different/);
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/b", user: "Not Valid", noPrompt: true, log: quiet }), /valid brain ID/);
  assert.ok(!existsSync(join(dir, "brain", "people")), "nothing was written");
});

test("init asks for what is missing and takes the defaults on an empty answer", async () => {
  const dir = template();
  const asked: string[] = [];
  const answers: Record<string, string> = { "Project repo on GitHub (owner/name)": "acme/shop", "This brain repo on GitHub (owner/name)": "acme/shop-brain", "Your brain ID (lowercase, e.g. alice), empty to skip": "bob" };
  await init({ dir, log: quiet, prompt: async (q) => { asked.push(q); return answers[q] ?? ""; } });
  assert.deepEqual(asked, ["Project repo on GitHub (owner/name)", "Project name", "This brain repo on GitHub (owner/name)", "The project's default branch", "Your brain ID (lowercase, e.g. alice), empty to skip", "Your name", "Your GitHub login (for auto-merge), empty to skip"]);
  const config = JSON.parse(readFileSync(join(dir, "unitas.config.json"), "utf8"));
  assert.equal(config.project.name, "shop", "the repo name is the default project name");
  assert.equal(config.project.defaultBranch, "main");
  const page = readFileSync(join(dir, "brain", "people", "bob.md"), "utf8");
  assert.match(page, /^name: "Bob"$/m);
  assert.doesNotMatch(page, /^github:/m, "no login given, no github line");
  assert.deepEqual(validateFile("brain/people/bob.md", page, { caps: loadConfig(dir).caps }), []);
});

test("init refuses names that would break the people page or signatures", async () => {
  const dir = template();
  await assert.rejects(init({ dir, project: "acme/shop", brain: "acme/b", user: "bob", userName: 'Bob "B"', noPrompt: true, log: quiet }), /can't contain quotes/);
  await assert.rejects(init({ dir, project: "acme/shop", name: "Shop · v2", brain: "acme/b", noPrompt: true, log: quiet }), /can't contain/);
  assert.match(readFileSync(join(dir, "unitas.config.json"), "utf8"), /your-org\/your-project/, "the config wasn't touched");
});
