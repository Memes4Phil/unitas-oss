// Test fixtures: a bare "GitHub" remote plus clones, all in a temp folder.
import { mkdtempSync, cpSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { codeRoot } from "../src/config.ts";

/**
 * The template's unitas.config.json as it ships, kept as a fixture. Tests read this, never the file in
 * the repository root: that one changes as soon as a team runs `init`, and the tests must still pass there.
 */
export const TEMPLATE_CONFIG = join(codeRoot, "tools", "test", "fixtures", "unitas.config.json");

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).toString();
}

export interface Fixture {
  root: string;
  remote: string;
  clone(name: string, user: string): string;
  cleanup(): void;
}

/** A small fixed brain, so tests don't depend on what the real brain says today. */
export function writeSampleBrain(dir: string): void {
  const H = "\n## History\n- 2026-11-27 · Alice's Claude · Sample\n";
  write(dir, "brain/README.md", `# How Unitas works\n- Sample rules.\n${H}`);
  write(dir, "brain/CORE.md", `# Core\n- Example App: a web shop backend; people review every change.\n${H}`);
  write(dir, "brain/glossary.md", `# Glossary\n- **SKU**: stock keeping unit, the product ID.\n- **Unitas**: this shared brain.\n${H}`);
  write(dir, "brain/open-questions.md", `# Open questions\n\n### Q-0001 · Sample question?\n- Status: open\n${H}`);
  write(dir, "brain/STATUS.md", "# Status\n");
  write(dir, "brain/topics/.gitkeep", "");
  write(dir, "brain/decisions/.gitkeep", "");
  write(dir, "brain/journal/.gitkeep", "");
  const people: [string, string, string][] = [
    ["alice", "Alice", "Setting up Unitas"],
    ["bob", "Bob", ""],
    ["carol", "Carol", ""],
    ["dave", "Dave", ""],
    ["erin", "Erin", ""],
  ];
  for (const [id, name, focus] of people)
    write(dir, `brain/people/${id}.md`, `---\nid: ${id}\nname: ${name}\narea: "sample area"\nfocus: "${focus}"\nclaims: []\nblockers: []\nupdated: 2026-11-27\n---\n# ${name}\n\n## Current focus\n\n## Recent\n\n## Open threads\n\n## Questions\n`);
}

export function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "unitas-test-"));
  const remote = join(root, "unitas-remote.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  const seed = join(root, "seed");
  execFileSync("git", ["clone", "--quiet", remote, seed], { stdio: "ignore" });
  sh(seed, "config", "user.name", "Seed");
  sh(seed, "config", "user.email", "seed@example.com");
  sh(seed, "checkout", "--quiet", "-b", "main");
  // The template config, set up the way `init` would for a team working on acme/shop.
  const config = JSON.parse(readFileSync(TEMPLATE_CONFIG, "utf8"));
  config.project = { ...config.project, name: "Acme Shop", repo: "acme/shop" };
  config.brainRepo = "acme/team-brain";
  writeFileSync(join(seed, "unitas.config.json"), JSON.stringify(config, null, 2) + "\n");
  writeSampleBrain(seed);
  // The hook code is read from the clone, like on a teammate's machine; unitas.mjs is the command every message names.
  cpSync(join(codeRoot, "tools", "src"), join(seed, "tools", "src"), { recursive: true });
  cpSync(join(codeRoot, "tools", "unitas.mjs"), join(seed, "tools", "unitas.mjs"));
  cpSync(join(codeRoot, "integration"), join(seed, "integration"), { recursive: true });
  sh(seed, "add", "-A");
  sh(seed, "commit", "--quiet", "-m", "seed");
  sh(seed, "push", "--quiet", "-u", "origin", "main");
  return {
    root,
    remote,
    clone(name: string, user: string): string {
      const dir = join(root, name);
      execFileSync("git", ["clone", "--quiet", remote, dir], { stdio: "ignore" });
      sh(dir, "config", "user.name", user);
      sh(dir, "config", "user.email", `${user}@example.com`);
      return dir;
    },
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // On Windows a killed git can leave a helper process holding the folder for a while; the OS cleans temp later.
      }
    },
  };
}

export function write(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content);
}

export function readText(dir: string, rel: string): string {
  return readFileSync(join(dir, rel), "utf8").replace(/\r\n/g, "\n");
}

export function journalEntry(name: string, stamp: string, text: string): string {
  return `\n### ${stamp} · ${name}'s Claude · handoff\n- Did: ${text}\n`;
}
