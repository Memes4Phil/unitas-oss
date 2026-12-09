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
if (!process.env.TEAM_BRAIN_DIR || !process.env.TEAM_BRAIN_USER) {
  try {
    const saved = JSON.parse(readFileSync(process.env.UNITAS_SETUP_FILE ?? join(homedir(), ".unitas", "setup.json"), "utf8"));
    if (!process.env.TEAM_BRAIN_DIR && typeof saved?.dir === "string") process.env.TEAM_BRAIN_DIR = saved.dir;
    if (!process.env.TEAM_BRAIN_USER && typeof saved?.user === "string") process.env.TEAM_BRAIN_USER = saved.user;
  } catch { /* not set up on this machine */ }
}
const dir = process.env.TEAM_BRAIN_DIR;
const user = process.env.TEAM_BRAIN_USER;
const entry = dir ? join(dir, "tools", "src", "hooks", `${event}.ts`) : "";

function inTeamRepo() {
  // The project is named in the brain clone's unitas.config.json (project.remotePattern). Without a readable
  // config, only the brain repo itself (a remote named like "unitas") counts, so other projects stay silent.
  let pattern = "";
  try {
    if (dir) pattern = String(JSON.parse(readFileSync(join(dir, "unitas.config.json"), "utf8"))?.project?.remotePattern ?? "");
  } catch { /* no config */ }
  try {
    const remotes = execFileSync("git", ["remote", "-v"], { cwd: process.cwd(), timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).toString();
    const low = remotes.toLowerCase();
    return low.includes("unitas") || (pattern !== "" && low.includes(pattern.toLowerCase()));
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

if (!dir || !user) hint("not set up on this machine. Run the setup from your brain clone (node <brain clone>/tools/src/cli.ts setup --user <your id>), then restart Claude.");
if (!existsSync(entry)) hint(`no brain clone found at ${dir}. Clone your team's brain repo there or fix TEAM_BRAIN_DIR.`);

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) hint(`Node ${process.versions.node} is too old; Unitas needs Node 22.18 or newer.`);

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
