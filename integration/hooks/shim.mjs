// Unitas hook shim. The plugin stays tiny: the real hook code lives in the brain clone
// ($TEAM_BRAIN_DIR/tools/src/hooks/*.ts), so fixes reach everyone with the next brain pull.
// Plain JavaScript on purpose: it must run even where the TypeScript code can't (old Node).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const event = process.argv[2] ?? "session-start";
const pluginRoot = process.argv[3] ?? "";

// The Stop reminder is on unless UNITAS_REMINDER=0, the topic hook unless UNITAS_TOPICS=0, the message check unless UNITAS_PROMPT_CHECK=0;
// exit before doing any work.
if (event === "stop" && process.env.UNITAS_REMINDER === "0") process.exit(0);
if (event === "post-tool-use" && process.env.UNITAS_TOPICS === "0") process.exit(0);
if (event === "user-prompt-submit" && process.env.UNITAS_PROMPT_CHECK === "0") process.exit(0);

// TEAM_BRAIN_DIR and TEAM_BRAIN_USER, or else the file `setup` writes (~/.unitas/setup.json): on macOS and
// Linux, apps started from the Dock or a launcher don't see variables set in the shell profile.
// The file also names the project and the brain repo, for the hint below when the clone is gone.
let saved = {};
try {
  const data = JSON.parse(readFileSync(process.env.UNITAS_SETUP_FILE ?? join(homedir(), ".unitas", "setup.json"), "utf8"));
  if (data && typeof data === "object") saved = data;
} catch { /* not set up on this machine */ }
const fromEnvironment = Boolean(process.env.TEAM_BRAIN_DIR);
if (!process.env.TEAM_BRAIN_DIR && typeof saved.dir === "string") process.env.TEAM_BRAIN_DIR = saved.dir;
if (!process.env.TEAM_BRAIN_USER && typeof saved.user === "string") process.env.TEAM_BRAIN_USER = saved.user;
const dir = process.env.TEAM_BRAIN_DIR;
const user = process.env.TEAM_BRAIN_USER;
const entry = dir ? join(dir, "tools", "src", "hooks", `${event}.ts`) : "";

// "owner/name" of a remote URL: its last two path segments, lower case, without ".git". The same rule
// as tools/src/project.ts, copied here because this file can't load TypeScript on an old Node.
function repoOf(url) {
  let path = url.trim();
  const scp = /^(?:[^/@\s]+@)?[^:/\s]+:(?!\/\/)(.+)$/.exec(path); // git@github.com:acme/shop.git
  if (scp) path = scp[1];
  else path = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, ""); // https://host/, ssh://git@host/
  path = path.replace(/[?#].*$/, "").replace(/\\/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = path.split("/").filter(Boolean);
  return parts.length < 2 ? "" : `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase();
}

function inTeamRepo() {
  // The team's repos by their exact owner/name: the project and the brain, from the brain clone's
  // unitas.config.json or, when the clone is gone, from the setup file. Every other folder stays
  // silent, also one whose remote merely contains the project's name or the word "unitas".
  let names = [saved.project, saved.brain];
  try {
    const config = JSON.parse(readFileSync(join(dir, "unitas.config.json"), "utf8"));
    names = [config?.project?.repo, config?.project?.remotePattern, config?.brainRepo];
  } catch { /* no clone or no config: the setup file's names stay */ }
  const want = names.filter((n) => typeof n === "string" && n.includes("/")).map((n) => n.trim().replace(/\.git$/i, "").toLowerCase());
  if (!want.length) return false;
  try {
    const remotes = execFileSync("git", ["remote", "-v"], { cwd: process.cwd(), timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).toString();
    return remotes.split("\n").some((line) => {
      // "origin  <url> (fetch)", and "(fetch) [blob:none]" in a partial clone
      const url = /^\S+\s+(.+?)(?:\s+\((?:fetch|push)\)(?:\s+\[[^\]]*\])?)?$/.exec(line.trim());
      return url !== null && want.includes(repoOf(url[1]));
    });
  } catch {
    return false;
  }
}

function hint(text) {
  // Only the session start says what is missing; the other hooks stay silent.
  if (event !== "session-start" || !inTeamRepo()) process.exit(0);
  process.stdout.write(JSON.stringify({
    systemMessage: `Unitas: ${text}`,
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: `The Unitas team brain is not loaded on this machine: ${text}` },
  }));
  process.exit(0);
}

// What to run, with the real path and brain ID where this machine knows them.
const cli = dir ? join(dir, "tools", "unitas.mjs") : "";
const setupCommand = `node ${cli && existsSync(cli) ? `"${cli.replace(/\\/g, "/")}"` : "<brain clone>/tools/unitas.mjs"} setup --user ${user || "<your id>"}`;

if (!dir || !user) hint(`not set up on this machine. Run the setup from your brain clone (${setupCommand}), then restart Claude Code.`);
if (!existsSync(entry)) {
  const brain = typeof saved.brain === "string" && saved.brain ? `github.com/${saved.brain}` : "your team's brain repo";
  hint(fromEnvironment
    ? `no brain clone found at ${dir}, where the TEAM_BRAIN_DIR variable points. Correct or remove that variable, then restart Claude Code.`
    : `no brain clone found at ${dir}. Run the setup again from where the clone is now, or from a fresh clone of ${brain} (${setupCommand}), then restart Claude Code.`);
}

// The hook code is TypeScript that Node runs directly. Ask Node whether it can, instead of comparing
// version numbers: 22.18 and newer can, but 23.0 to 23.5 can't, and a comparison let those through.
if (!process.features?.typescript) hint(`it needs Node 22.18 or newer (this is ${process.version}). Get it at https://nodejs.org, then restart Claude Code.`);

let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch { /* no input */ }

try {
  const mod = await import(pathToFileURL(entry).href);
  await mod.run({ stdin, pluginRoot });
} catch (err) {
  // Never block a session because of the brain.
  process.stderr.write(`Unitas hook failed: ${err?.stack ?? err}\n`);
  process.exit(0);
}
