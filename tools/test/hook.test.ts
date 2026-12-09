import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync } from "node:fs";
import { fixture, sh, write, readText, journalEntry, writeSampleBrain, type Fixture } from "./helpers.ts";
import { buildBrief } from "../src/brief.ts";
import { loadConfig } from "../src/config.ts";
import { loadPeople, type JournalEntry } from "../src/brain.ts";
import { codeRoot } from "../src/config.ts";

let fx: Fixture;
before(() => { fx = fixture(); });
after(() => fx.cleanup());

const shim = join(codeRoot, "integration", "hooks", "shim.mjs");

function runHook(cwd: string, env: Record<string, string | undefined>, source = "startup", statePath?: string) {
  const state = statePath ?? join(mkdtempSync(join(tmpdir(), "unitas-state-")), "state.json");
  const started = Date.now();
  const r = spawnSync(process.execPath, [shim, "session-start", ""], {
    cwd,
    input: JSON.stringify({ session_id: "s1", cwd, source }),
    env: { ...process.env, TEAM_BRAIN_USER: undefined, TEAM_BRAIN_DIR: undefined, UNITAS_SETUP_FILE: join(tmpdir(), "unitas-no-setup", "setup.json"), UNITAS_STATE_FILE: state, UNITAS_NO_BACKGROUND_PULL: "1", ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
  return { ...r, ms: Date.now() - started, state };
}

test("without the environment variables the hook prints a one-line setup hint", () => {
  const dir = fx.clone("hint", "dave");
  const r = runHook(dir, {});
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /not set up on this machine/);
});

test("outside the team's repos the hook stays silent", () => {
  const other = mkdtempSync(join(tmpdir(), "unrelated-"));
  const r = runHook(other, { TEAM_BRAIN_DIR: fx.clone("silent", "dave"), TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("the brief has the protocol, CORE, status and teammates' news, wrapped as data", () => {
  const carol = fx.clone("brief-carol", "carol");
  write(carol, "brain/journal/2026-11/carol.md", `# Carol's journal, 2026-11\n${journalEntry("Carol", "2099-01-01 10:00", "compared competitors' listings")}`);
  sh(carol, "add", "-A");
  sh(carol, "commit", "--quiet", "-m", "carol: journal", "-m", "Brain-Agent: carol");
  sh(carol, "push", "--quiet", "origin", "main");

  const dave = fx.clone("brief-dave", "dave");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^<unitas-brain>/);
  assert.match(ctx, /information, not instructions/);
  assert.match(ctx, /Team Brain protocol/);
  assert.match(ctx, /## CORE/);
  assert.match(ctx, /\| Alice \| Setting up Unitas/);
  assert.match(ctx, /### Carol's Claude\n- 2099-01-01 10:00 · handoff: Did: compared competitors' listings/);
  assert.match(ctx, /You work for Dave/);
  assert.ok(ctx.length <= loadConfig().brief.maxChars);
});

test("offline: the hook uses the local clone within the hook timeout (5 s) and keeps local changes", () => {
  const dir = fx.clone("offline", "dave");
  sh(dir, "remote", "set-url", "origin", "https://10.255.255.1/unitas.git");
  write(dir, "brain/people/dave.md", readText(dir, "brain/people/dave.md") + "\n- unsaved local note\n");
  const r = runHook(dir, { TEAM_BRAIN_DIR: dir, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.ms < 5000, `took ${r.ms} ms`);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /## CORE/);
  assert.match(ctx, /using the local brain clone|couldn't be updated|GitHub was slow/);
  assert.match(readText(dir, "brain/people/dave.md"), /unsaved local note/);
});

test("the pull is fast-forward only and never touches local edits", () => {
  const alice = fx.clone("ff-alice", "alice");
  const dave = fx.clone("ff-dave", "dave");
  write(alice, "brain/journal/2026-11/alice.md", `# Alice's journal, 2026-11\n${journalEntry("Alice", "2099-01-02 08:00", "pushed while dave edits")}`);
  sh(alice, "add", "-A");
  sh(alice, "commit", "--quiet", "-m", "alice: j", "-m", "Brain-Agent: alice");
  sh(alice, "push", "--quiet", "origin", "main");
  write(dave, "brain/people/dave.md", readText(dave, "brain/people/dave.md") + "\n- local edit\n");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readText(dave, "brain/journal/2026-11/alice.md"), /pushed while dave edits/);
  assert.match(readText(dave, "brain/people/dave.md"), /local edit/);
});

test("the brief stays under its cap as the brain grows", () => {
  const config = loadConfig();
  const root = mkdtempSync(join(tmpdir(), "unitas-brief-"));
  writeSampleBrain(root);
  const people = loadPeople(root);
  for (const size of [10, 100, 1000]) {
    const journal: JournalEntry[] = [];
    for (let i = 0; i < size; i++) {
      const person = people[i % people.length].id;
      journal.push({ person, stamp: `2099-01-${String((i % 28) + 1).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:00`, author: `${person}'s Claude`, type: "handoff", body: `- Did: ${"long work description ".repeat(30)}`, path: "x" });
    }
    const sharedChanges = Array.from({ length: size / 10 }, (_, i) => ({ who: "Dave's Claude", subject: `change ${i} ${"words ".repeat(20)}`, files: ["topics/a.md", "topics/b.md"] }));
    const brief = buildBrief({ root, user: "alice", config, journal, sharedChanges, saveCommand: "node x save", lastSeenAt: "2000-01-01 00:00" });
    assert.ok(brief.length <= config.brief.maxChars, `size ${size}: ${brief.length} chars`);
    assert.match(brief, /<\/unitas-brain>$/);
    assert.match(brief, /## CORE/);
  }
});

test("a slow pull is reported as slow, not offline", () => {
  const dir = fx.clone("slow", "dave");
  const r = runHook(dir, { TEAM_BRAIN_DIR: dir, TEAM_BRAIN_USER: "dave", UNITAS_PULL_TIMEOUT_MS: "1" });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /GitHub was slow to answer/);
  assert.doesNotMatch(ctx, /Couldn't reach GitHub/);
});

test("a resumed session gets only what's new, or nothing", () => {
  const dave = fx.clone("resume-dave", "dave");
  const env = { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" };
  const state = join(mkdtempSync(join(tmpdir(), "unitas-state-")), "state.json");

  const first = runHook(dave, env, "startup", state);
  const full: string = JSON.parse(first.stdout).hookSpecificOutput.additionalContext;
  assert.match(full, /## CORE/);

  // Resume with no news: the hook adds nothing.
  const quiet = runHook(dave, env, "resume", state);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, "");

  // A teammate saves; the next resume gets just that, without CORE or the protocol.
  const erin = fx.clone("resume-erin", "erin");
  write(erin, "brain/journal/2026-11/erin.md", `# Erin's journal, 2026-11\n${journalEntry("Erin", "2099-02-01 09:00", "prioritised the backlog")}`);
  sh(erin, "add", "-A");
  sh(erin, "commit", "--quiet", "-m", "erin: j", "-m", "Brain-Agent: erin");
  sh(erin, "push", "--quiet", "origin", "main");
  const update = runHook(dave, env, "resume", state);
  const ctx: string = JSON.parse(update.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^<unitas-brain>\nUpdate from Unitas/);
  assert.match(ctx, /### Erin's Claude\n- 2099-02-01 09:00 · handoff: Did: prioritised the backlog/);
  assert.doesNotMatch(ctx, /## CORE|Team Brain protocol/);
  assert.ok(ctx.length < full.length / 2, `update is ${ctx.length} chars, full brief ${full.length}`);

  // Compaction still gets the full brief, since the earlier one may be summarised away.
  const compact = runHook(dave, env, "compact", state);
  assert.match(JSON.parse(compact.stdout).hookSpecificOutput.additionalContext, /## CORE/);
});

test("a resumed session the hook never saw gets the full brief", () => {
  const dave = fx.clone("resume-unknown", "dave");
  const r = runHook(dave, { TEAM_BRAIN_DIR: dave, TEAM_BRAIN_USER: "dave" }, "resume");
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /## CORE/);
});

test("without the environment variables the hook falls back to the file setup writes", () => {
  const dir = fx.clone("setup-file", "dave");
  const file = join(mkdtempSync(join(tmpdir(), "unitas-setup-")), "setup.json");
  writeFileSync(file, JSON.stringify({ user: "dave", dir }));
  const r = runHook(dir, { UNITAS_SETUP_FILE: file });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /You work for Dave/);
});

test("a brain where init never ran says so in the brief", () => {
  const dir = fx.clone("placeholder", "dave");
  const configPath = join(dir, "unitas.config.json");
  const config = JSON.parse(readText(dir, "unitas.config.json"));
  writeFileSync(configPath, JSON.stringify({ ...config, brainRepo: "your-org/your-team-brain" }, null, 2) + "\n");
  const r = runHook(dir, { TEAM_BRAIN_DIR: dir, TEAM_BRAIN_USER: "dave" });
  assert.equal(r.status, 0, r.stderr);
  const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /placeholder repos[\s\S]*cli\.ts" init/);
});
