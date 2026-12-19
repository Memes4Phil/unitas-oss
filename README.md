# Unitas

Unitas is a shared memory for teams in which everyone works on the same project with a coding agent. It is built around [Claude Code](https://docs.claude.com/en/docs/claude-code) and also works with Codex, Gemini CLI, Copilot CLI and other agents (see [Works with](#works-with)).

Every agent session starts from scratch. Your agent doesn't know what your teammate's agent changed yesterday, why the login works the way it does, or that someone is halfway through rewriting the module you're about to touch. Unitas keeps that knowledge in a second git repository, the team brain: short markdown files about the project, its parts, its decisions and who is working on what. Every session starts with a summary of it, and a handful of commands let the agent write back when it finishes a task.

There's no server and no API key. The brain is a normal private GitHub repository, the tools are TypeScript files that Node runs directly, and the writing is done by the agent sessions you already have.

## What it looks like

Bob's agent finishes a task, and Bob runs `/unitas:handoff`. The agent writes a short entry in his journal, updates his line in the team status, and sends Alice a heads-up because the change touches her area. The next time Alice opens a session in the project, it starts with this (shortened):

```
## For you: 1 open heads-up from teammates
- H-0001 · 2026-12-09 16:42 · from Bob's agent: The auth topic now covers src/mail too; read it before you change reset.ts

## Status (who is working on what)
| Who   | Working on                            | Claims | Blockers | Updated    |
|-------|---------------------------------------|--------|----------|------------|
| Alice | Login rework                          | auth   | –        | 2026-12-09 |
| Bob   | Password reset on the new mail service | mail   | –        | 2026-12-09 |

## Since your last session (2026-12-08 18:05)
### Bob's agent
- 2026-12-09 16:40 · handoff: Did: moved password reset to the new mail service (src/mail/reset.ts);
  Decided: reset links expire after 30 minutes, see decisions/0002; Open: the old reset table can be dropped
```

When her Claude later opens `src/auth/session.ts`, it gets `brain/topics/auth.md`, the team's notes on how login works, without being asked.

## What's in the brain

| Path | What |
|---|---|
| `brain/CORE.md` | What the project is, its architecture, hard rules and current phase. Loaded in every session. |
| `brain/topics/` | One file per part of the project: how it works, key files, gotchas. Each lists the code paths it covers. |
| `brain/decisions/` | One file per decision, with the reasons and the rejected alternatives. |
| `brain/people/` | One page per person: current focus, recent work, open threads. |
| `brain/journal/` | What each person's agent did, one file per person per month. Append-only. |
| `brain/inbox/` | Heads-ups for one person. |
| `brain/open-questions.md`, `brain/glossary.md` | Things nobody is sure about, and project terms. |

The full rules for writing and reviewing are in [brain/README.md](brain/README.md). The agents read them too.

## Works with

| Agent | What you get | How it is connected | How well tested |
|---|---|---|---|
| Claude Code (CLI and desktop app) | Everything. The brief loads by itself, topic notes arrive when a covered file is opened, heads-ups arrive in open chats, a reminder comes before a session ends, and there are `/unitas:*` commands. | `setup` installs the plugin. | Used daily. |
| Codex CLI, Gemini CLI, Copilot CLI | The same brief and the same procedures, started by the agent: it runs the brief command at the start of a session and follows the handoff procedure before it finishes. | `setup` writes a short block into the agent's own instructions file. | Built from each tool's documentation. Not yet run end to end by the author: please report what you see. |
| Cursor and any other agent that can run a command | Same as the row above. | `setup` prints the block; paste it into the agent's user rules. | Same as the row above. |

Outside Claude Code there are no slash commands. You say what you want ("do the Unitas handoff", "search the brain for the login rework") and the agent follows the matching file in `integration/skills/` in the brain clone. Topic notes on opening a file, heads-ups in the middle of a chat and the end-of-session reminder are Claude Code only.

A save writes outside the project folder and uses the network, so an agent that asks before such commands will ask before a save. Approve it.

## Requirements

- A coding agent: Claude Code (the CLI or the desktop app), or one from the table above
- Node.js 22.18 or newer, Git, and the [GitHub CLI](https://cli.github.com) logged in with `gh auth login`
- A GitHub account on github.com (GitHub Enterprise Server isn't supported yet). The brain lives in its own repository next to your project's
- The brain repository's `main` branch must accept direct pushes from teammates. People pages, journals, heads-ups and decision numbers go straight to it, so a rule that forces every change through a pull request breaks Unitas. If your organisation applies such a rule to every repository, ask for an exception for the brain repository first
- Windows, macOS or Linux

## Set up a new team

One person does this once.

```sh
gh repo create my-team-brain --private --template Memes4Phil/unitas-oss
gh repo clone my-team-brain
cd my-team-brain
node tools/unitas.mjs init
```

(Without the GitHub CLI for the first two lines: open this repository on github.com, choose "Use this template", create a private repository, and `git clone` it.)

`init` asks for the project's GitHub repository (`OWNER/NAME`), the project's name, your brain ID (a short lowercase name such as `alice`) and your name. It finds the brain repository and your GitHub login by itself. Then it asks one last question: commit this, push it and set up this machine now? Answer yes and your own machine is done; skip ahead to "Restart your agent" below.

To skip the questions, pass everything as flags; `--yes` also says yes to the last one:

```sh
node tools/unitas.mjs init --project acme/shop --name "Acme Shop" --user alice --user-name Alice --yes
```

`init` ends by printing what your teammates need: the link where you give them access (Settings > Collaborators in the brain repository; they have to accept the invitation GitHub sends) and the two lines they run.

Keep the brain repository private. It describes your project and your team's work.

## Set up each teammate

Each teammate does this once, in the folder that holds the project, with their own brain ID in place of `THEIR-ID`:

```sh
git clone https://github.com/OWNER/my-team-brain.git
node my-team-brain/tools/unitas.mjs setup --user THEIR-ID
```

Or they paste one sentence into their coding agent and let it do both: "Clone https://github.com/OWNER/my-team-brain next to this project and run its Unitas setup for the brain ID THEIR-ID."

`setup` checks Node, your git identity and the GitHub CLI, remembers your brain ID and the clone, creates your people page if there is none, and connects every coding agent it finds on the machine. A line that starts with `!` has to be fixed before Unitas works; setup says how. Running it again is safe.

**Restart your agent**, open a session in the project repository, and you should see "Unitas brief loaded" (in Claude Code) or the agent reading the brief as its first step (elsewhere). Run `/unitas:onboard` once, or ask for "the Unitas onboarding": it walks you through what the brain knows and fills in your people page.

The brief appears only in a clone of the project repository named in `init`. If you work in a fork, add the team repository as a remote there: `git remote add upstream https://github.com/OWNER/NAME.git`.

Nothing gets added to the project repository.

### What setup changes on your machine, and how to undo it

| What | Where | Undo |
|---|---|---|
| Your brain ID, the clone's path and the two repository names | `~/.unitas/setup.json` (on Windows also the user variables `TEAM_BRAIN_USER` and `TEAM_BRAIN_DIR`) | Delete the file (and the two variables) |
| Claude Code may read and edit the clone | `permissions.additionalDirectories` in `~/.claude/settings.json`; the old file is kept as `settings.json.unitas-backup` | Remove the entry, or restore the backup |
| The Claude Code plugin | Marketplace `unitas`, plugin `unitas@unitas` | `claude plugin uninstall unitas@unitas` |
| The instruction block for Codex, Gemini CLI or Copilot CLI | Between the `unitas:begin` and `unitas:end` markers in `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md` or `~/.copilot/copilot-instructions.md`; the old file is kept once as `<file>.unitas-backup` | Delete the block |
| Your people page | `brain/people/<id>.md` in the brain repository, pushed | Leave it; teammates' heads-ups need it |

Setup only touches the agents it finds. On a machine without Claude Code it writes nothing under `~/.claude`.

## Day to day

| Command | What it does |
|---|---|
| `/unitas:handoff` | Run this when a task is done. Updates your people page and journal, moves decisions and gotchas into the shared files, sends heads-ups, saves. |
| `/unitas:record <what>` | Records one fact, gotcha, decision, open question or correction right away. |
| `/unitas:tell <id> <what>` | Tells one teammate something they have to act on. |
| `/unitas:search <words>` | Searches the brain. |
| `/unitas:team [days]` | What each teammate's agent did lately. |
| `/unitas:review` | Goes through open brain pull requests by others; approves and merges, or comments. |
| `/unitas:onboard` | A tour of the brain for someone new. |
| `/unitas:curate` | Tidies up: re-checks outdated topics against the code, merges duplicates, keeps CORE short. Opens a pull request. |

In an agent without slash commands, ask for the same thing in words. Everything the commands run is also available directly: `node tools/unitas.mjs help` lists it.

These happen on their own in Claude Code:

- At the start of a session the brain clone is updated (fast-forward only, never touching local edits) and the brief is loaded.
- When Claude opens a project file that a topic covers, it gets that topic once per session. `UNITAS_TOPICS=0` turns this off.
- In a chat that stays open for days, new heads-ups and teammates' news arrive with your next message. The brain is pulled in the background at most every 10 minutes. `UNITAS_PROMPT_CHECK=0` turns this off.
- If a session changed project code and nothing went into the brain, Claude offers to write the handoff before it stops. `UNITAS_REMINDER=0` turns this off.

### How changes get into the brain

The commands save through `node tools/unitas.mjs save`, which checks every changed file and the save's own summary first. Common secret formats, tokens, email addresses, phone numbers, order IDs, oversized files and badly formatted entries stop the save, and nothing is committed.

Your own people page, journal and heads-ups go straight to `main`. Changes to shared files (CORE, topics, decisions, glossary, open questions) go to a branch and a pull request. A GitHub Action merges the routine ones by itself once the checks pass: a new topic, a topic you own, text added to someone else's topic, a new open question, and anything in a brain that has only one member. Everything else waits for a teammate or their agent to review it, for example rewording someone else's topic, changing who owns a topic, changing CORE or a decision, or any change to the Unitas code. The rules are plain code in [tools/src/triage.ts](tools/src/triage.ts); no model decides what gets merged.

No agent approves its own person's change. A person can always merge their own pull request on GitHub, which is what a team of two does when the other one is away; the save prints the link.

When something goes wrong, the save says so and ends with an error: GitHub refused the push (no write access, or a protected `main`), or the change was pushed but the pull request could not be opened. In the second case it prints the link to open it by hand. Nothing is reviewed or merged until that pull request exists.

### Decision numbers

If two people record a decision at the same time, they would both pick the same next number. So numbers are reserved first. `node tools/unitas.mjs decision-number "Use Redis for sessions"` appends a line to `brain/decisions/numbers.md` and pushes it straight away. If the project keeps its own decision log (`decisions.projectLog` in the config, default `docs/decisions.md`), the number also stays above the highest one there.

## Optional extras

Everything below is off until you configure it. The workflows skip themselves when their secrets are missing. They expect a private brain repository: on public repositories GitHub blocks `pull_request_target` workflows by default, so the review cards and PR summaries wouldn't run there. All secrets and variables are listed in [.env.example](.env.example); set them with `gh secret set NAME --repo OWNER/my-team-brain` or under Settings > Secrets and variables > Actions.

**Discord feed.** Create a `#unitas-feed` and a `#unitas-review` channel, add a webhook to each (Edit Channel > Integrations > Webhooks), and store the URLs as `UNITAS_FEED_WEBHOOK` and `UNITAS_REVIEW_WEBHOOK`. Accepted changes then show up in the feed, and every brain pull request gets a card in the review channel that is updated as it moves on.

**Staleness check.** Every night, a workflow looks for topics and decisions whose code has changed since someone last verified them, lists them in `brain/STALE.md` (which every brief shows) and posts the list. It needs read access to the project through a deploy key:

```sh
ssh-keygen -t ed25519 -N "" -C unitas -f unitas_key
gh repo deploy-key add unitas_key.pub --repo OWNER/PROJECT --title "Unitas (read-only)"
gh secret set PROJECT_DEPLOY_KEY --repo OWNER/my-team-brain < unitas_key
rm unitas_key unitas_key.pub
```

**Nightly curate.** A Claude Code Action runs `/unitas:curate` every night and comments a summary on each new brain pull request. It runs on one teammate's Claude subscription rather than an API key, so check that this fits their plan. It never approves or merges anything.

```sh
claude setup-token
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo OWNER/my-team-brain
gh variable set UNITAS_CURATE_ID --body alice --repo OWNER/my-team-brain
gh variable set UNITAS_CURATE_NAME --body Alice --repo OWNER/my-team-brain
```

`claude setup-token` prints the token; paste it when `gh secret set` asks. Then go to Settings > Actions > General and tick "Allow GitHub Actions to create and approve pull requests" so the run can open its pull request.

**Review cards for project pull requests.** Copy [examples/project-discord.yml](examples/project-discord.yml) into the project repository as `.github/workflows/discord.yml` and follow the comments at the top of the file.

**Discord bot.** A bot that answers questions from the brain and the project code, lists open pull requests, and can review one when asked. It runs on any machine with Node and Claude Code. See [hub/README.md](hub/README.md).

## What to expect

A new brain is empty, and an empty brain gives an agent nothing to work with. It gets useful once the team has been running the handoff for a week or two and the first topics and decisions are in. On day one, run `/unitas:onboard`: on a new brain it offers to draft `CORE.md` and topics for the two or three central parts of the project from the code. Read the drafts before they are saved.

Unitas is made for teams of two or more. It works for one person, whose changes then merge by themselves, but most of what it does is about what a teammate did.

Some limits:

- It is built on GitHub: the GitHub CLI, pull requests and Actions. GitLab or Bitbucket would need changes.
- Outside Claude Code it is wired from each agent's documentation and has not been run end to end yet (see [Works with](#works-with)).
- Agents follow the brain's rules most of the time, not always. Reviews and the end-of-session reminder catch most of the misses.
- Anyone who can push to the brain repository can change the code that runs on every teammate's machine, and can push past the review rules: they are enforced by the tools and the checks, not by GitHub permissions. Give write access only to people you'd trust with that, and review changes to `tools/`, `integration/`, `hub/` and `.github/` like any other code. The auto-merge never merges them.
- The secret scanner only recognises common formats. gitleaks runs in CI as a second check, but that is after the push: a secret it finds is already in the repository's history.
- CI runs on Linux and Windows. macOS should work the same, but it has seen less use.

## Updating

The code runs from your brain clone, so it updates whenever the clone is pulled. The slash commands come from the installed Claude Code plugin. When those change, the brief says so, and you run:

```sh
claude plugin marketplace update unitas
claude plugin update unitas@unitas
```

To pull a new Unitas release into your brain repository, replace the Unitas folders with the release's and send that through a pull request. Your `brain/` content and your `unitas.config.json` stay as they are.

```sh
git remote add upstream https://github.com/Memes4Phil/unitas-oss.git   # first time only
git fetch upstream
git switch -c update-unitas
git rm -r -q tools integration hub examples .github
git checkout upstream/main -- tools integration hub examples .github brain/README.md CHANGELOG.md
git commit -m "Update Unitas"
git push -u origin update-unitas
gh pr create --fill
```

`brain/README.md` comes from the release because it holds the rules the tools enforce. If your team changed it, compare the two before you commit.

## Development

```sh
cd tools
npm ci
npx tsc -p .
npm test
npx tsc -p ../hub
cd ../hub
npm test
```

There's no build step and there are no runtime dependencies: Node 22.18+ runs the TypeScript directly, and the only dev dependencies are `typescript` and `@types/node`. `tools/unitas.mjs` is the entry people and agents are shown; it checks the Node version and hands over to `tools/src/cli.ts`. The tests create throwaway git repositories, never touch the network, and read their own copy of the template config (`tools/test/fixtures/`), so they also pass in a brain where `init` has run.

## Support

Unitas is shared as is. Bug reports are welcome as [issues](https://github.com/Memes4Phil/unitas-oss/issues/new/choose); security problems go through private reporting, see [SECURITY.md](SECURITY.md). I don't take pull requests or feature requests. If you want something to work differently, change it in your own copy; [CONTRIBUTING.md](CONTRIBUTING.md) has the notes for that.

## License

[MIT](LICENSE)
