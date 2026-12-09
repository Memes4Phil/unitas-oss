#!/usr/bin/env node
// Unitas command line. Run with Node 22.18+ (TypeScript runs directly, no build step):
//   node tools/src/cli.ts <command> [options]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brainDir, codeRoot, userId, loadConfig, readState, UserError } from "./config.ts";
import { save } from "./save.ts";
import { validateFile, formatIssues, classify, isGenerated, isBinaryLibraryFile, type Issue } from "./validate.ts";
import { walk, loadPeople, statusFile, read } from "./brain.ts";
import { checkLibrary, isLibraryPath, readForValidation } from "./library.ts";
import { search, formatHits } from "./search.ts";
import { buildBrief, teamReport } from "./brief.ts";
import { gitOk, show, status as gitStatus } from "./git.ts";
import { setup } from "./setup.ts";
import { findStale, staleFile } from "./stale.ts";
import { reserveDecision, unreservedDecisions, LEDGER } from "./decisions.ts";
import { refreshProposals } from "./refresh.ts";
import { gitSync } from "./git.ts";
import { tell, done, openHeadsUps, parseInbox, inboxPath } from "./headsups.ts";
import { triage } from "./triage.ts";
import { init } from "./init.ts";

const HELP = `Unitas (team brain) commands:
  init [--project owner/name] [--name "Project"] [--brain owner/name] [--user <id>] [--user-name "Name"] [--github login]
        First-time setup of a new brain: fills in unitas.config.json and creates your people page
        (asks for what is missing when run in a terminal).
  save -m "<summary>" [--slug s] [--branch <id>/<slug>] [--dry-run]
        Validate brain changes. Your own people page and journal go straight to main;
        shared docs become a pull request on <id>/<slug>. --branch updates an open proposal.
  validate [--all | --base <rev>]   Check brain files (secrets, caps, frontmatter, History, journals).
  status [--write]                  Who is working on what (writes brain/STATUS.md with --write).
  search <query> [--type t] [--by id] [--limit n]
  team [--days 7]                   What each teammate's Claude did lately.
  brief                             Print the session brief.
  stale --project <dir> [--ref r] [--write]
                                    Flag topics and decisions whose covered code changed since they were verified.
  decision-number "<title>" [--project <dir>]
        Reserve the next decision number (straight to main, never clashes). Use it in
        decisions/NNNN-<slug>.md and in the project's docs/decisions.md.
  refresh [--all] [--branch <id>/<slug>]
        Fix open brain proposals that conflict with main only in History lines (merges main
        into them). Default: your own proposals; --all: everyone's (for reviewers).
  tell <id> "<what and why>"       Send a teammate a heads-up (straight to main). Their Claude shows it
                                    in the brief and, in open chats, with their next message.
  done <H-NNNN> [--for <id>]        Close a heads-up (in your inbox, or in <id>'s).
  inbox [--for <id>] [--all]        Open heads-ups for you (--all: closed ones too).
  triage --head <rev> [--base origin/main] [--author <id>]
        Would this brain change merge by itself, or does it need a person? (Same rules as the
        auto-merge workflow.)
  setup --user <id> [--dir <path>]  One-time setup on a teammate's machine.`;

function parseArgs(argv: string[]): { cmd: string; pos: string[]; flags: Record<string, string | true> } {
  const [cmd = "help", ...rest] = argv;
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-m") flags.message = rest[++i] ?? "";
    else if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith("-")) flags[k] = rest[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { cmd, pos, flags };
}

const s = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

async function validateCommand(dir: string, flags: Record<string, string | true>): Promise<number> {
  const config = loadConfig(dir);
  const issues: Issue[] = [];
  let checked = 0;
  const checkedPaths: string[] = [];
  let library = Boolean(flags.all);
  const check = async (path: string, oldRev?: string) => {
    const { content, size } = readForValidation(dir, path);
    // Binary library files have no text to compare, so don't load their old version.
    const old = oldRev && !isBinaryLibraryFile(path) ? await show(dir, oldRev, path) : undefined;
    issues.push(...validateFile(path, content, { caps: config.caps, old, size }));
    if (isLibraryPath(path)) library = true;
    checkedPaths.push(path);
    checked++;
  };
  const base = s(flags.base);
  if (flags.all) {
    for (const rel of walk(join(dir, "brain"))) await check(`brain/${rel}`);
  }
  if (base) {
    const diff = await gitOk(dir, ["diff", "--name-status", "--no-renames", base, "HEAD"]);
    let integrationChanged = false;
    for (const line of diff.split("\n").filter(Boolean)) {
      const [code, path] = line.split("\t");
      if (path.startsWith("integration/")) integrationChanged = true;
      if (isLibraryPath(path)) library = true; // a deleted file can leave its card behind
      if (!path.startsWith("brain/") || code === "D") continue;
      if (isGenerated(classify(path))) continue;
      await check(path, base);
    }
    if (integrationChanged) {
      const ver = (t: string | null) => (t ? (JSON.parse(t) as { version?: string }).version : undefined);
      const before = ver(await show(dir, base, "integration/.claude-plugin/plugin.json"));
      const after = ver(read(dir, "integration/.claude-plugin/plugin.json"));
      if (before && before === after) issues.push({ path: "integration/.claude-plugin/plugin.json", message: `the plugin changed but its version is still ${after}; bump it so teammates see the update` });
    }
  }
  if (!flags.all && !base) {
    for (const e of await gitStatus(dir)) {
      if (isLibraryPath(e.path)) library = true;
      if (!e.path.startsWith("brain/") || e.deleted) continue;
      await check(e.path, "HEAD");
    }
  }
  if (library) issues.push(...checkLibrary(dir));
  const first = config.decisions?.firstNumber;
  if (first) {
    let ledger = "";
    try { ledger = read(dir, LEDGER); } catch { /* no numbers reserved yet */ }
    for (const path of unreservedDecisions(checkedPaths, ledger, first))
      issues.push({ path, message: "this decision number wasn't reserved; reserve one with the decision-number command and rename the file" });
  }
  if (issues.length) {
    process.stderr.write(`Brain validation failed (${issues.length} problem(s)):\n${formatIssues(issues)}\n`);
    return 1;
  }
  process.stdout.write(`Brain validation passed (${checked} file(s) checked).\n`);
  return 0;
}

async function main(): Promise<number> {
  const { cmd, pos, flags } = parseArgs(process.argv.slice(2));
  const dir = s(flags.dir) ?? brainDir();
  switch (cmd) {
    case "save": {
      await save({
        dir,
        user: userId(),
        message: s(flags.message) ?? pos.join(" "),
        slug: s(flags.slug),
        branch: s(flags.branch),
        dryRun: Boolean(flags["dry-run"]),
      });
      return 0;
    }
    case "validate":
      return validateCommand(dir, flags);
    case "status": {
      const text = statusFile(loadPeople(dir));
      if (flags.write) {
        const path = join(dir, "brain", "STATUS.md");
        let old = "";
        try { old = readFileSync(path, "utf8"); } catch { /* new */ }
        if (old.replace(/\r\n/g, "\n") !== text) writeFileSync(path, text);
        process.stdout.write(old.replace(/\r\n/g, "\n") === text ? "STATUS.md is up to date.\n" : "STATUS.md updated.\n");
      } else process.stdout.write(text);
      return 0;
    }
    case "search": {
      const hits = search(dir, pos.join(" "), { type: s(flags.type), by: s(flags.by), limit: s(flags.limit) ? Number(flags.limit) : undefined });
      process.stdout.write(formatHits(hits) + "\n");
      return 0;
    }
    case "team":
      process.stdout.write(teamReport(dir, Number(s(flags.days) ?? 7)) + "\n");
      return 0;
    case "brief": {
      const user = userId();
      const st = readState();
      const saveCommand = `node "${join(dir, "tools", "src", "cli.ts").replace(/\\/g, "/")}" save`;
      process.stdout.write(buildBrief({ root: dir, user, config: loadConfig(dir), lastSeenAt: st.lastSeenAt, saveCommand }) + "\n");
      return 0;
    }
    case "stale": {
      const project = s(flags.project);
      if (!project) throw new UserError("give the project repo: stale --project <path to the project repo>");
      const report = await findStale(dir, project, s(flags.ref) ?? "HEAD");
      const text = staleFile(report);
      if (flags.write) {
        const path = join(dir, "brain", "STALE.md");
        let old = "";
        try { old = readFileSync(path, "utf8").replace(/\r\n/g, "\n"); } catch { /* new */ }
        // Ignore the date line when comparing, so an unchanged result doesn't make a commit every night.
        const strip = (x: string) => x.replace(/^Checked .*$/m, "");
        if (strip(old) !== strip(text)) writeFileSync(path, text);
        process.stdout.write(strip(old) === strip(text) ? "STALE.md is up to date.\n" : `STALE.md updated: ${report.stale.length} possibly stale doc(s).\n`);
      } else process.stdout.write(text);
      return 0;
    }
    case "decision-number": {
      const config = loadConfig(dir);
      // The project repo: --project, or the folder this runs in when it is the project.
      let project = s(flags.project);
      if (!project && (gitSync(process.cwd(), ["remote", "-v"], 1500) ?? "").toLowerCase().includes(config.project.remotePattern.toLowerCase()))
        project = process.cwd();
      const num = await reserveDecision({ dir, user: userId(), title: s(flags.title) ?? pos.join(" "), projectDir: project });
      const nnnn = String(num).padStart(4, "0");
      process.stdout.write(
        `Decision number ${nnnn} is reserved for you${project ? "" : " (project log not checked: pass --project <dir>)"}.\n` +
          `Use it for brain/decisions/${nnnn}-<slug>.md and as row ${num} in the project's ${config.decisions?.projectLog ?? "docs/decisions.md"}.\n`,
      );
      return 0;
    }
    case "refresh": {
      const branch = s(flags.branch);
      const lines = await refreshProposals({ dir, user: userId(), all: Boolean(flags.all), branches: branch ? [branch] : undefined, log: () => {} });
      process.stdout.write((lines.length ? lines.join("\n") : "No conflicting brain proposals.") + "\n");
      return 0;
    }
    case "tell": {
      const [to, ...rest] = pos;
      if (!to) throw new UserError('who and what: tell bob "Erin\'s PR adds V2 and V3 migrations: rename yours to V4"');
      const id = await tell({ dir, user: userId(), to, text: rest.join(" ") });
      process.stdout.write(`Heads-up ${id} sent to ${to}. Their Claude sees it with their next message or session.\n`);
      return 0;
    }
    case "done": {
      if (!pos[0]) throw new UserError("which one: done H-0003");
      await done({ dir, user: userId(), id: pos[0], inbox: s(flags.for) });
      process.stdout.write(`${pos[0].toUpperCase()} marked done.\n`);
      return 0;
    }
    case "triage": {
      const head = s(flags.head);
      if (!head) throw new UserError("which change: triage --head origin/<id>/<slug>");
      const t = await triage(dir, s(flags.base) ?? "origin/main", head, s(flags.author) ?? userId());
      process.stdout.write(`${t.auto ? "Routine: merges by itself once the checks are green." : "Needs a person:"}\n${t.reasons.map((r) => `  - ${r}`).join("\n")}\n`);
      return 0;
    }
    case "inbox": {
      const who = s(flags.for) ?? userId();
      const all = parseInbox(read(dir, inboxPath(who)));
      const shown = flags.all ? all : openHeadsUps(read(dir, inboxPath(who)));
      if (!shown.length) process.stdout.write(`No ${flags.all ? "" : "open "}heads-ups for ${who}.\n`);
      for (const h of shown) process.stdout.write(`${h.id} · ${h.stamp} · from ${h.from}${h.done ? ` · done ${h.done.stamp} (${h.done.by})` : ""}\n  ${h.text}\n`);
      return 0;
    }
    case "init":
      // The copy this runs from, never TEAM_BRAIN_DIR: that may be another team's brain.
      await init({
        dir: s(flags.dir) ?? codeRoot,
        project: s(flags.project),
        name: s(flags.name),
        brain: s(flags.brain),
        branch: s(flags.branch),
        user: s(flags.user),
        userName: s(flags["user-name"]),
        github: s(flags.github),
        noPrompt: Boolean(flags.yes),
      });
      return 0;
    case "setup":
      return setup({ user: s(flags.user), dir: s(flags.dir), skipPlugin: Boolean(flags["skip-plugin"]) });
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP + "\n");
      return 0;
    default:
      process.stderr.write(`Unknown command "${cmd}".\n${HELP}\n`);
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof UserError) process.stderr.write(`Unitas: ${err.message}\n`);
    else process.stderr.write(`Unitas failed: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  },
);
