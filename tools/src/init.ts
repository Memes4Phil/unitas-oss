// First-time setup of a new team brain: fills in unitas.config.json, names the project in CORE.md and
// creates the first people page. Run once in a fresh copy of the Unitas template, then commit and push.
// Asks for what is missing when it runs in a terminal; with every value given as a flag it never asks.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { gitSync } from "./git.ts";
import { UserError } from "./config.ts";

export interface InitOptions {
  dir: string;
  project?: string; // owner/name of the project repo on GitHub
  name?: string; // the project's display name
  brain?: string; // owner/name of this brain repo; default: from the origin remote
  branch?: string; // the project's default branch
  user?: string; // brain ID of the person running init
  userName?: string; // their display name
  github?: string; // their GitHub login (needed for auto-merge of routine changes)
  /** Never ask, even in a terminal (tests, scripts). */
  noPrompt?: boolean;
  /** Answers questions instead of the terminal (tests). Gets the question and the default; "" takes the default. */
  prompt?: (question: string, fallback: string) => Promise<string>;
  log?: (s: string) => void;
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const ID = /^[a-z][a-z0-9-]{0,30}$/;
const SAFE_NAME = /^[^"\\·\r\n]{1,60}$/;

/** "https://github.com/o/r.git", "git@github.com:o/r.git" -> "o/r" (null for anything else). */
export function repoFromRemote(url: string): string | null {
  const m = /github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function personPage(id: string, name: string, github?: string): string {
  return [
    "---",
    `id: ${id}`,
    `name: "${name}"`,
    ...(github ? [`github: ${github}`] : []),
    'area: "not filled in yet"',
    'focus: "Not filled in yet"',
    "claims: []",
    "blockers: []",
    `updated: ${new Date().toISOString().slice(0, 10)}`,
    "---",
    `# ${name}`,
    "",
    "## Current focus",
    "Not filled in yet.",
    "",
    "## Recent",
    "",
    "## Open threads",
    "",
    "## Questions",
    "",
  ].join("\n");
}

export async function init(opts: InitOptions): Promise<{ config: Record<string, unknown>; person?: string }> {
  const log = opts.log ?? ((s: string) => process.stdout.write(s + "\n"));
  const configPath = join(opts.dir, "unitas.config.json");
  if (!existsSync(configPath)) throw new UserError(`no unitas.config.json in ${opts.dir}: run init in a copy of the Unitas template`);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;

  const canAsk = !opts.noPrompt && !opts.prompt && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const rl = canAsk ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (question: string, fallback = ""): Promise<string> => {
    if (opts.noPrompt) return fallback;
    if (opts.prompt) return (await opts.prompt(question, fallback)).trim() || fallback;
    if (!rl) return fallback;
    const a = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim();
    return a || fallback;
  };

  try {
    const remote = gitSync(opts.dir, ["remote", "get-url", "origin"], 3000) ?? "";
    const detectedBrain = repoFromRemote(remote) ?? "";

    const project = opts.project ?? (await ask("Project repo on GitHub (owner/name)"));
    if (!REPO.test(project)) throw new UserError(`the project repo must look like owner/name, not "${project}" (--project owner/name)`);
    const projectRepoName = project.split("/")[1];
    const name = opts.name ?? (await ask("Project name", projectRepoName));
    if (!name.trim()) throw new UserError("give the project a name (--name)");
    if (!SAFE_NAME.test(name.trim())) throw new UserError(`the project name "${name}" can't contain quotes, backslashes, "·" or line breaks, and is at most 60 characters`);
    const brain = opts.brain ?? (await ask("This brain repo on GitHub (owner/name)", detectedBrain));
    if (!REPO.test(brain)) throw new UserError(`the brain repo must look like owner/name, not "${brain}" (--brain owner/name)`);
    if (brain.toLowerCase() === project.toLowerCase()) throw new UserError("the brain repo and the project repo must be two different repositories");
    const branch = opts.branch ?? (await ask("The project's default branch", "main"));

    const user = (opts.user ?? (await ask("Your brain ID (lowercase, e.g. alice), empty to skip"))).trim().toLowerCase();
    if (user && !ID.test(user)) throw new UserError(`"${user}" isn't a valid brain ID (lowercase letters, digits, dashes)`);
    const userName = user ? (opts.userName ?? (await ask("Your name", user.charAt(0).toUpperCase() + user.slice(1)))).trim() : "";
    // The name ends up in a quoted frontmatter value and in signatures ("<Name>'s Claude · ...").
    if (userName && !SAFE_NAME.test(userName)) throw new UserError(`your name "${userName}" can't contain quotes, backslashes, "·" or line breaks, and is at most 60 characters`);
    const github = user ? (opts.github ?? (await ask("Your GitHub login (for auto-merge), empty to skip"))).trim() : "";
    if (github && !/^[A-Za-z0-9-]{1,39}$/.test(github)) throw new UserError(`"${github}" isn't a GitHub login`);

    config.project = { ...(config.project ?? {}), name: name.trim(), repo: project, remotePattern: projectRepoName.toLowerCase(), defaultBranch: branch || "main" };
    config.brainRepo = brain;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    log(`  ✓ unitas.config.json: project ${project} ("${name.trim()}"), brain ${brain}`);

    const corePath = join(opts.dir, "brain", "CORE.md");
    if (existsSync(corePath)) {
      const core = readFileSync(corePath, "utf8");
      const updated = core.replace(/^# Example Project: core facts$/m, `# ${name.trim()}: core facts`);
      if (updated !== core) {
        writeFileSync(corePath, updated);
        log("  ✓ brain/CORE.md names the project (fill in the rest with your Claude: /unitas:onboard, then /unitas:record)");
      }
    }

    let person: string | undefined;
    if (user) {
      person = join(opts.dir, "brain", "people", `${user}.md`);
      if (existsSync(person)) log(`  ✓ brain/people/${user}.md already exists`);
      else {
        mkdirSync(dirname(person), { recursive: true });
        writeFileSync(person, personPage(user, userName || user, github || undefined));
        log(`  ✓ brain/people/${user}.md created`);
      }
    }

    log(
      [
        "",
        "Next:",
        '  1. Commit and push:  git add -A && git commit -m "Set up Unitas" && git push',
        `  2. On each teammate's machine:  node tools/src/cli.ts setup --user <their id>`,
        "  3. Optional: the Discord feed, the nightly checks and the bot (see the README).",
      ].join("\n"),
    );
    return { config, person };
  } finally {
    rl?.close();
  }
}
