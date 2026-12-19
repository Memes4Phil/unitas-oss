// First-time setup of a new team brain: fills in unitas.config.json, names the project in CORE.md and
// creates the first people page. Run once in a clone of the team's new brain repository.
// It asks only for what it can't find out itself (the brain repo comes from the clone's origin, the
// GitHub login from the GitHub CLI); with every value given as a flag it never asks.
// With `finish` it also commits what it wrote, pushes it and sets this machine up. Either way it ends
// with the lines to send to teammates, with the real addresses filled in.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { gitOk, gitSync, requireIdentity } from "./git.ts";
import { UserError, localStamp, notInitialised } from "./config.ts";
import { pushWithRetry, subjectFor } from "./save.ts";
// setup.ts and this file use each other (init ends by running setup; setup makes a people page the
// way init does). Both only reach for the other inside functions, so the load order doesn't matter.
import { setup, githubLogin, runCommand, nothingInstalled, type Runner } from "./setup.ts";

export interface InitOptions {
  dir: string;
  project?: string; // owner/name of the project repo on GitHub
  name?: string; // the project's display name
  brain?: string; // owner/name of this brain repo; default: from the origin remote
  branch?: string; // the project's default branch; default: main
  user?: string; // brain ID of the person running init
  userName?: string; // their display name
  github?: string; // their GitHub login (needed for auto-merge of routine changes); default: from the GitHub CLI
  /**
   * Finish the job without asking: commit the files init wrote, push them when the clone's origin is
   * this brain on GitHub, and run the setup for this machine. Without it init never commits by
   * itself: where a person can be asked (a terminal), it asks once at the end, and nowhere else.
   */
  finish?: boolean;
  /** Never ask, even in a terminal (tests, scripts). */
  noPrompt?: boolean;
  /** Answers questions instead of the terminal (tests). Gets the question and the default; "" takes the default. */
  prompt?: (question: string, fallback: string) => Promise<string>;
  /** Passed on to setup (see SetupOptions): a home folder of its own, and the programs that may be started. */
  home?: string;
  run?: Runner;
  onPath?: (cmd: string) => boolean;
  log?: (s: string) => void;
}

export interface InitResult {
  config: Record<string, unknown>;
  person?: string;
  /** What the finish step did, when it ran. */
  committed?: boolean;
  pushed?: boolean;
  /** 0, or 1 when the finish step left something for the person to do (not pushed, or setup found problems). */
  code: number;
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const ID = /^[a-z][a-z0-9-]{0,30}$/;
/** A name ends up in a quoted frontmatter value and in signatures ("Alice's Claude · ...", "Bob's Codex · ..."). */
export const SAFE_NAME = /^[^"\\·\r\n]{1,60}$/;
/** GitHub logins are letters, digits and dashes; company-managed accounts also carry an underscore ("alice_acme"). */
export const GITHUB_LOGIN = /^[A-Za-z0-9_-]{1,39}$/;
/** Stands for a teammate's brain ID in the lines init prints. Capitals on purpose: "<their id>" breaks when pasted into a shell. */
export const ID_PLACEHOLDER = "THEIR-ID";
export const FINISH_QUESTION = "Commit this, push it and set up this machine now? [Y/n]";

const TEMPLATE_TITLE = /^# Example Project: core facts(?=\r?$)/m;

/** "https://github.com/o/r.git", "git@github.com:o/r.git" -> "o/r" (null for anything else, also a host that only ends in "github.com"). */
export function repoFromRemote(url: string): string | null {
  const m = /(?:^|[/@.])github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

export function personPage(id: string, name: string, github?: string): string {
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

/** What the person who ran init sends to each teammate: the access page, the two commands, and a sentence for their coding agent. */
export function teammateBlock(brain: string): string {
  const command = `node ${brain.split("/")[1]}/tools/unitas.mjs setup --user ${ID_PLACEHOLDER}`;
  return [
    "For each teammate:",
    `  1. Give them access to the brain repo (they accept the invitation GitHub sends): https://github.com/${brain}/settings/access`,
    `  2. They run these two lines in the folder that holds the project, with their own brain ID (lowercase, like alice) in place of ${ID_PLACEHOLDER}:`,
    `       git clone https://github.com/${brain}.git`,
    `       ${command}`,
    "     Or they paste this sentence into their coding agent:",
    `       Clone https://github.com/${brain} next to this project and run its Unitas setup for the brain ID ${ID_PLACEHOLDER}: ${command}`,
  ].join("\n");
}

/** Adds one line at the end of the "## History" section (and the section itself to a file without one). */
function addHistoryLine(text: string, line: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^## History\s*$/.test(l));
  if (start === -1) return `${text.trimEnd()}${eol}${eol}## History${eol}${line}${eol}`;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2} /.test(lines[end])) end++;
  while (end > start + 1 && !lines[end - 1].trim()) end--; // back over the empty lines that close the section
  lines.splice(end, 0, line);
  return lines.join(eol);
}

/**
 * Where this clone's origin points: the GitHub "owner/name" ("" for no origin, another host or a
 * local folder) and the address as git has it. `remote get-url` gives the address git really uses,
 * after any url.<x>.insteadOf rewrite; the line in .git/config is what the person wrote. Either one
 * naming GitHub counts.
 */
function originOf(dir: string): { repo: string; url: string } {
  const urls = [gitSync(dir, ["remote", "get-url", "origin"], 3000), gitSync(dir, ["config", "--get", "remote.origin.url"], 3000)].map((u) => (u ?? "").trim());
  for (const url of urls) {
    const repo = repoFromRemote(url);
    if (repo) return { repo, url };
  }
  // The address is shown to the person, so a name and password written into it are left out.
  return { repo: "", url: (urls[0] || urls[1]).replace(/\/\/[^/@\s]+@/, "//") };
}

/**
 * Why the finish step can't run in this folder (one sentence), or null when it can. `elsewhere`: the
 * brain has to live in another folder, so nothing more is to be done in this one.
 */
function finishBlocker(dir: string, shown: string): { why: string; elsewhere: boolean } | null {
  // "" when the folder is the top of a repository; a path when it only sits inside someone else's.
  if (gitSync(dir, ["rev-parse", "--show-prefix"])?.trim() !== "")
    return { why: "this folder is not a git repository of its own. Create your brain repository on GitHub from the Unitas template, clone it, and run init in that clone.", elsewhere: true };
  if (gitSync(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]) === null)
    return { why: 'this repository has no commit yet. Commit the Unitas template first (git add -A, then git commit -m "Unitas template"), then run init again.', elsewhere: false };
  const branch = gitSync(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim();
  if (branch !== "main") return { why: `this clone is on ${branch ? `branch "${branch}"` : "no branch"}, and Unitas keeps the brain on main. Switch with: git -C "${shown}" switch main`, elsewhere: false };
  return null;
}

export async function init(opts: InitOptions): Promise<InitResult> {
  const log = opts.log ?? ((s: string) => process.stdout.write(s + "\n"));
  const { dir } = opts;
  const shown = resolve(dir).replace(/\\/g, "/");
  const configPath = join(dir, "unitas.config.json");
  if (!existsSync(configPath)) throw new UserError(`no unitas.config.json in ${dir}: run init in a copy of the Unitas template`);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  // A home folder of its own stands for a machine of its own (setup.ts): then nothing real is started.
  const run = opts.run ?? (opts.home === undefined ? runCommand : nothingInstalled);

  const terminal = !opts.noPrompt && !opts.prompt && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const asks = !opts.noPrompt && (Boolean(opts.prompt) || terminal);
  // The finish step commits and pushes. Whatever would stop it is found out before a question is
  // asked or a file is written, so nobody answers everything and then learns git has no name for them.
  const blocker = finishBlocker(dir, shown);
  if (opts.finish && blocker) throw new UserError(`nothing was changed: ${blocker.why}`);
  const offer = !opts.finish && asks && !blocker;
  if (opts.finish || offer) await requireIdentity(dir);

  const rl = terminal ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (question: string, fallback = ""): Promise<string> => {
    if (opts.noPrompt) return fallback;
    if (opts.prompt) return (await opts.prompt(question, fallback)).trim() || fallback;
    if (!rl) return fallback;
    const a = (await rl.question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim();
    return a || fallback;
  };

  try {
    const origin = originOf(dir);

    const project = opts.project ?? (await ask("Project repo on GitHub (owner/name)"));
    if (!REPO.test(project)) throw new UserError(`the project repo must look like owner/name, not "${project}" (--project owner/name)`);
    const projectRepoName = project.split("/")[1];
    const name = (opts.name ?? (await ask("Project name", projectRepoName))).trim();
    if (!name) throw new UserError("give the project a name (--name)");
    if (!SAFE_NAME.test(name)) throw new UserError(`the project name "${name}" can't contain quotes, backslashes, "·" or line breaks, and is at most 60 characters`);
    // The brain repo is where this clone came from; only a clone without a GitHub origin has to say.
    const brain = opts.brain ?? (origin.repo || (await ask("This brain repo on GitHub (owner/name)")));
    if (!REPO.test(brain)) throw new UserError(`the brain repo must look like owner/name, not "${brain}" (--brain owner/name)`);
    if (brain.toLowerCase() === project.toLowerCase()) throw new UserError("the brain repo and the project repo must be two different repositories");
    const branch = (opts.branch ?? "").trim() || "main";

    const user = (opts.user ?? (await ask("Your brain ID (lowercase, e.g. alice), empty to skip"))).trim().toLowerCase();
    if (user && !ID.test(user)) throw new UserError(`"${user}" isn't a valid brain ID (lowercase letters, digits, dashes)`);
    const pageRel = `brain/people/${user}.md`;
    const pageIsNew = Boolean(user) && !existsSync(join(dir, pageRel));
    // The name and the login only go into a new people page: a page that is there keeps what it says.
    let userName = (opts.userName ?? "").trim();
    let github = (opts.github ?? "").trim();
    let githubFrom = "";
    if (pageIsNew) {
      if (opts.userName === undefined) userName = (await ask("Your name", user.charAt(0).toUpperCase() + user.slice(1))).trim();
      if (opts.github === undefined) {
        // Ask the GitHub CLI before asking the person; when it doesn't answer, the question is still there.
        github = await githubLogin(run);
        if (github) githubFrom = " (from the GitHub CLI)";
        else github = (await ask("Your GitHub login (for auto-merge), empty to skip")).trim();
      }
    }
    if (userName && !SAFE_NAME.test(userName)) throw new UserError(`your name "${userName}" can't contain quotes, backslashes, "·" or line breaks, and is at most 60 characters`);
    if (github && !GITHUB_LOGIN.test(github)) throw new UserError(`"${github}" isn't a GitHub login`);

    // From here on files change. `wrote` lists them, for the commit.
    const wrote = ["unitas.config.json"];
    // The project is recognised by its exact owner/name (project.ts). An old `remotePattern` is only
    // kept when it is an owner/name itself, the extra name of a fork or mirror someone added by hand.
    const { remotePattern, ...kept } = (config.project ?? {}) as Record<string, unknown>;
    config.project = { ...kept, name, repo: project, defaultBranch: branch, ...(typeof remotePattern === "string" && remotePattern.includes("/") ? { remotePattern } : {}) };
    config.brainRepo = brain;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    log(`  ✓ unitas.config.json: project ${project} ("${name}"), brain ${brain}`);

    const corePath = join(dir, "brain", "CORE.md");
    if (existsSync(corePath)) {
      const core = readFileSync(corePath, "utf8");
      if (TEMPLATE_TITLE.test(core)) {
        // A shared doc that changes needs a new History line: without it the checks on the very first push fail.
        const renamed = core.replace(TEMPLATE_TITLE, () => `# ${name}: core facts`);
        writeFileSync(corePath, addHistoryLine(renamed, `- ${localStamp().slice(0, 10)} · Unitas · Set up for ${name}`));
        wrote.push("brain/CORE.md");
        log("  ✓ brain/CORE.md names the project (your coding agent fills in the rest with you: the onboard skill, /unitas:onboard in Claude Code)");
      }
    }

    let person: string | undefined;
    if (user) {
      person = join(dir, "brain", "people", `${user}.md`);
      if (!pageIsNew) log(`  ✓ ${pageRel} already exists`);
      else {
        mkdirSync(dirname(person), { recursive: true });
        writeFileSync(person, personPage(user, userName || user, github || undefined));
        wrote.push(pageRel);
        log(`  ✓ ${pageRel} created ${github ? `with the GitHub login ${github}${githubFrom}` : 'without a GitHub login (add a "github:" line to it later, so your routine changes can merge by themselves)'}`);
      }
    }

    const result: InitResult = { config, person, code: 0 };
    let finish = opts.finish === true;
    if (offer) {
      const answer = opts.prompt ? (await opts.prompt(FINISH_QUESTION, "Y")).trim() : rl ? (await rl.question(`${FINISH_QUESTION} `)).trim() : "";
      finish = /^(y|yes)?$/i.test(answer);
    }
    rl?.close();

    if (finish) {
      // On the brain's first setup everything init stands for goes into the commit, also what an
      // earlier run left uncommitted. Later runs commit only what this run wrote, so a CORE that
      // someone is editing never reaches main this way.
      let first = false;
      try {
        first = notInitialised(JSON.parse(gitSync(dir, ["show", "HEAD:unitas.config.json"]) ?? ""));
      } catch { /* no config in the last commit: then only what this run wrote */ }
      const paths = first ? ["unitas.config.json", "brain/CORE.md", ...(user ? [pageRel] : [])].filter((p) => existsSync(join(dir, p))) : wrote;
      await gitOk(dir, ["add", "--", ...paths]);
      if ((await gitOk(dir, ["status", "--porcelain", "--", ...paths])).trim()) {
        const subject = user ? subjectFor(user, `Set up Unitas for ${name}`) : `Set up Unitas for ${name}`;
        await gitOk(dir, ["commit", "--quiet", "-m", subject, ...(user ? ["-m", `Brain-Agent: ${user}`] : []), "--", ...paths]);
        result.committed = true;
        log(`  ✓ committed: ${subject}`);
      } else {
        result.committed = false;
        log("  ✓ nothing new to commit");
      }

      // Push only to the brain repo this config names. A clone of something else (the public
      // template, a local folder, another host) is never pushed to by init.
      result.pushed = false;
      if (origin.repo && origin.repo.toLowerCase() === brain.toLowerCase()) {
        try {
          result.pushed = await pushWithRetry(dir, () => {});
          if (result.pushed) log(`  ✓ pushed to https://github.com/${brain}`);
          else log(`  ! not pushed: GitHub couldn't be reached. Nothing is lost; push it later with: git -C "${shown}" push origin HEAD:main`);
        } catch (e) {
          if (!(e instanceof UserError)) throw e;
          log(`  ! not pushed: ${e.message.trim().split("\n")[0]}`);
        }
      } else if (!origin.url) {
        log(`  ! not pushed: this clone has no "origin" remote, so there is nowhere to push to. Once ${brain} exists on GitHub, run these two lines:`);
        log(`      git -C "${shown}" remote add origin https://github.com/${brain}.git\n      git -C "${shown}" push -u origin main`);
      } else {
        log(`  ! not pushed: this clone's origin is ${origin.url}, not github.com/${brain}, and init pushes only to the brain repo named in unitas.config.json. If origin should be that repo, run the first line; then push with the second:`);
        log(`      git -C "${shown}" remote set-url origin https://github.com/${brain}.git\n      git -C "${shown}" push origin HEAD:main`);
      }
      if (!result.pushed) result.code = 1;

      if (user) {
        log("");
        if ((await setup({ user, dir, name: userName || undefined, home: opts.home, run: opts.run, onPath: opts.onPath, log: opts.log })) !== 0) result.code = 1;
      } else {
        log(`  - this machine was not set up, because init was given no brain ID. Run: node "${shown}/tools/unitas.mjs" setup --user YOUR-ID`);
      }
    } else {
      const setupLine = `node "${shown}/tools/unitas.mjs" setup --user ${user || "YOUR-ID"}`;
      log(
        blocker
          ? ["", `Next, on this machine: ${blocker.why}`, ...(blocker.elsewhere ? [] : [`  Afterwards set this machine up:  ${setupLine}`])].join("\n")
          : [
              "",
              "Next, on this machine:",
              "  1. Commit and push what init wrote:",
              `       git -C "${shown}" add ${wrote.join(" ")}`,
              `       git -C "${shown}" commit -m "Set up Unitas"${user ? ` -m "Brain-Agent: ${user}"` : ""}`,
              `       git -C "${shown}" push origin HEAD:main`,
              `  2. Set this machine up:  ${setupLine}`,
              "  Or let init do all of that: run it again with the same options and --yes.",
            ].join("\n"),
      );
    }

    log(["", teammateBlock(brain), "", "Optional extras (the Discord feed, the nightly checks, the bot) are in the README."].join("\n"));
    return result;
  } finally {
    rl?.close();
  }
}
