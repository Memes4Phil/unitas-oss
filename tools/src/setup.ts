// One-time setup on a teammate's machine: environment variables, Claude Code settings,
// and the Unitas plugin. Safe to run again; it only adds what's missing.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { codeRoot, loadConfig, notInitialised, setupFile, writeSetup } from "./config.ts";
import { loadPeople } from "./brain.ts";

function run(cmd: string, args: string[], cwd?: string): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((done) => {
    const finish = (e: unknown, out: unknown, err: unknown) => done({ ok: !e, out: String(out ?? ""), err: String(err ?? (e instanceof Error ? e.message : "")) });
    execFile(cmd, args, { cwd, timeout: 120_000, windowsHide: true }, (e, out, err) => {
      const missing = (e as NodeJS.ErrnoException | null)?.code === "ENOENT";
      if (missing && process.platform === "win32") {
        // npm-installed tools are .cmd files, which need a shell on Windows.
        execFile(`${cmd}.cmd`, args.map((a) => `"${a}"`), { cwd, timeout: 120_000, windowsHide: true, shell: true }, finish);
      } else finish(e, out, err);
    });
  });
}

const ok = (s: string) => process.stdout.write(`  ✓ ${s}\n`);
const warn = (s: string) => process.stdout.write(`  ! ${s}\n`);
const step = (s: string) => process.stdout.write(`\n${s}\n`);

export async function setup(opts: { user?: string; dir?: string; skipPlugin?: boolean }): Promise<number> {
  const dir = resolve(opts.dir ?? codeRoot);
  const user = (opts.user ?? process.env.TEAM_BRAIN_USER ?? "").trim().toLowerCase();
  const people = loadPeople(dir);
  if (!user) {
    process.stderr.write(`Give your brain ID: setup --user <id>  (${people.length ? `one of: ${people.map((p) => p.id).join(", ")}` : "lowercase, e.g. alice"})\n`);
    return 2;
  }
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(user)) {
    process.stderr.write(`"${user}" isn't a valid brain ID (lowercase letters, digits, dashes).\n`);
    return 2;
  }
  process.stdout.write(`Unitas setup for "${user}" with the brain clone at ${dir}\n`);
  let problems = 0;

  step("1. Tools");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 18)) ok(`Node ${process.versions.node}`);
  else { warn(`Node ${process.versions.node} is too old: install Node 22.18 or newer (https://nodejs.org)`); problems++; }
  const gitName = await run("git", ["config", "user.name"], dir);
  const gitEmail = await run("git", ["config", "user.email"], dir);
  if (gitName.ok && gitEmail.ok && gitName.out.trim()) ok(`git identity: ${gitName.out.trim()}`);
  else { warn('set your git identity: git config --global user.name "Your Name" and git config --global user.email "you@example.com"'); problems++; }
  const gh = await run("gh", ["auth", "status"]);
  if (gh.ok) ok("GitHub CLI is logged in");
  else { warn("install the GitHub CLI (https://cli.github.com) and log in with gh auth login; saving uses it to open review PRs"); problems++; }
  if (!people.some((p) => p.id === user)) warn(`there is no brain/people/${user}.md yet; /unitas:onboard or your first /unitas:handoff creates it`);
  else ok(`people page brain/people/${user}.md`);
  if (notInitialised(loadConfig(dir))) {
    warn("this brain still has the template's placeholder repos in unitas.config.json: run `node tools/src/cli.ts init` in it first (see the README)");
    problems++;
  }

  step("2. Your brain ID and clone on this machine");
  try {
    ok(`saved in ${writeSetup(user, dir)}`);
  } catch (e) {
    warn(`couldn't write ${setupFile()} (${e instanceof Error ? e.message : e})`);
    problems++;
  }
  if (process.platform === "win32") {
    for (const [k, v] of [["TEAM_BRAIN_USER", user], ["TEAM_BRAIN_DIR", dir]] as const) {
      const r = await run("setx", [k, v]);
      if (r.ok) ok(`${k}=${v} (user variable)`);
      else { warn(`couldn't set ${k}: ${r.err.trim()}`); problems++; }
    }
  } else {
    // The file above is enough for Claude Code and the hooks. The variables make the commands in the
    // README work in a terminal, and they win over the file.
    warn("optional, for your terminal: add these lines to your shell profile (~/.zshrc or ~/.bashrc):");
    process.stdout.write(`    export TEAM_BRAIN_USER=${user}\n    export TEAM_BRAIN_DIR="${dir}"\n`);
  }

  step("3. Claude Code settings (file access to the brain clone)");
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const settingsPath = join(configDir, "settings.json");
  try {
    let settings: Record<string, unknown> = {};
    if (existsSync(settingsPath)) {
      settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    }
    const permissions = (settings.permissions ?? {}) as Record<string, unknown>;
    const dirs = Array.isArray(permissions.additionalDirectories) ? (permissions.additionalDirectories as string[]) : [];
    const want = dir.replace(/\\/g, "/");
    if (dirs.some((d) => resolve(d).toLowerCase() === resolve(want).toLowerCase())) ok(`additionalDirectories already has ${want}`);
    else {
      if (existsSync(settingsPath)) copyFileSync(settingsPath, `${settingsPath}.unitas-backup`);
      permissions.additionalDirectories = [...dirs, want];
      settings.permissions = permissions;
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
      ok(`added ${want} to permissions.additionalDirectories in ${settingsPath}${existsSync(`${settingsPath}.unitas-backup`) ? " (backup: settings.json.unitas-backup)" : ""}`);
    }
  } catch (e) {
    warn(`couldn't update ${settingsPath} (${e instanceof Error ? e.message : e}). Add "${dir.replace(/\\/g, "/")}" to permissions.additionalDirectories by hand.`);
    problems++;
  }

  step("4. Unitas plugin");
  if (opts.skipPlugin) warn("skipped (--skip-plugin)");
  else {
    const version = await run("claude", ["--version"]);
    if (!version.ok) {
      warn("the claude command isn't on PATH. In the Claude desktop app: Code tab > plugins > add marketplace > choose the folder");
      process.stdout.write(`    ${dir}\n    then install "unitas" from it.\n`);
    } else {
      const add = await run("claude", ["plugin", "marketplace", "add", dir]);
      if (add.ok) ok("marketplace \"unitas\" added");
      else if (/already/i.test(add.err + add.out)) {
        await run("claude", ["plugin", "marketplace", "update", "unitas"]);
        ok("marketplace \"unitas\" already there (updated)");
      } else { warn(`couldn't add the marketplace: ${(add.err || add.out).trim()}`); problems++; }
      const inst = await run("claude", ["plugin", "install", "unitas@unitas"]);
      if (inst.ok) ok("plugin unitas@unitas installed (the desktop app's Code tab uses the same install)");
      else if (/already/i.test(inst.err + inst.out)) {
        await run("claude", ["plugin", "update", "unitas@unitas"]);
        ok("plugin unitas@unitas already installed (updated)");
      } else { warn(`couldn't install the plugin: ${(inst.err || inst.out).trim()}`); problems++; }
    }
  }

  step("5. Next");
  process.stdout.write(
    [
      "  Quit and restart Claude Code and the Claude desktop app (new environment variables are only read at start).",
      "  Then open a session in the project repo: you should see \"Unitas brief loaded\". Try /unitas:onboard.",
      problems ? `\n  ${problems} thing(s) above need fixing first.` : "",
    ].join("\n") + "\n",
  );
  return problems ? 1 : 0;
}
