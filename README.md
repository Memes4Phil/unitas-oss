# Unitas

Unitas is a shared memory for teams in which everyone works on the same project with [Claude Code](https://docs.claude.com/en/docs/claude-code).

Every Claude Code session starts from scratch. Your Claude doesn't know what your teammate's Claude changed yesterday, why the login works the way it does, or that someone is halfway through rewriting the module you're about to touch. Unitas keeps that knowledge in a second git repository, the team brain: short markdown files about the project, its parts, its decisions and who is working on what. A hook loads a summary at the start of every session, and a handful of slash commands let Claude write back when it finishes a task.

There's no server and no API key. The brain is a normal private GitHub repository, the tools are TypeScript files that Node runs directly, and the writing is done by the Claude Code sessions you already have.

## What it looks like

Bob's Claude finishes a task, and Bob runs `/unitas:handoff`. His Claude writes a short entry in his journal, updates his line in the team status, and sends Alice a heads-up because the change touches her area. The next time Alice opens Claude Code in the project, her session starts with this (shortened):

```
## For you: 1 open heads-up from teammates
- H-0001 · 2026-12-09 16:42 · from Bob's Claude: The auth topic now covers src/mail too; read it before you change reset.ts

## Status (who is working on what)
| Who   | Working on                            | Claims | Blockers | Updated    |
|-------|---------------------------------------|--------|----------|------------|
| Alice | Login rework                          | auth   | –        | 2026-12-09 |
| Bob   | Password reset on the new mail service | mail   | –        | 2026-12-09 |

## Since your last session (2026-12-08 18:05)
### Bob's Claude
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
| `brain/journal/` | What each person's Claude did, one file per person per month. Append-only. |
| `brain/inbox/` | Heads-ups for one person. |
| `brain/open-questions.md`, `brain/glossary.md` | Things nobody is sure about, and project terms. |

The full rules for writing and reviewing are in [brain/README.md](brain/README.md). Claude reads them too.

## Requirements

- Claude Code (the CLI or the desktop app)
- Node.js 22.18 or newer, Git, and the [GitHub CLI](https://cli.github.com) logged in with `gh auth login`
- A GitHub account; the brain lives in its own repository next to your project's
- Windows, macOS or Linux

## Set up a new team

One person does this once.

```sh
gh repo create my-team-brain --private --template Memes4Phil/unitas-oss
gh repo clone my-team-brain
cd my-team-brain
node tools/src/cli.ts init
```

`init` asks for the project's GitHub repository (`owner/name`), the project's name, your brain ID (a short lowercase name such as `alice`) and your GitHub login. It writes them into `unitas.config.json`, puts the project name into `brain/CORE.md` and creates your page in `brain/people/`. To skip the questions, pass everything as flags: `init --project acme/shop --name "Acme Shop" --user alice --user-name Alice --github alice-gh --yes`.

Push the result and give your teammates write access:

```sh
git add -A
git commit -m "Set up Unitas"
git push
gh api -X PUT repos/<owner>/my-team-brain/collaborators/<their-github-login> -f permission=push
```

Keep the brain repository private. It describes your project and your team's work.

## Set up each teammate

Everyone, including the person who ran `init`, does this on their own machine:

```sh
git clone https://github.com/<owner>/my-team-brain.git
node my-team-brain/tools/src/cli.ts setup --user <your-id>
```

`setup` saves your brain ID and the clone's path (in `~/.unitas/setup.json`, and on Windows also as the user environment variables `TEAM_BRAIN_USER` and `TEAM_BRAIN_DIR`). It lets Claude Code read and edit the clone by adding it to `permissions.additionalDirectories` in `~/.claude/settings.json`, after backing that file up. Then it installs the `unitas` plugin from the clone and checks Node, your git identity and the GitHub CLI. Running it again is safe.

Restart Claude Code, open a session in the project repository, and you should see "Unitas brief loaded". Run `/unitas:onboard` once: it walks you through what the brain knows and fills in your people page.

Nothing gets added to the project repository.

## Day to day

| Command | What it does |
|---|---|
| `/unitas:handoff` | Run this when a task is done. Updates your people page and journal, moves decisions and gotchas into the shared files, sends heads-ups, saves. |
| `/unitas:record <what>` | Records one fact, gotcha, decision, open question or correction right away. |
| `/unitas:tell <id> <what>` | Tells one teammate something they have to act on. |
| `/unitas:search <words>` | Searches the brain. |
| `/unitas:team [days]` | What each teammate's Claude did lately. |
| `/unitas:review` | Goes through open brain pull requests by others; approves and merges, or comments. |
| `/unitas:onboard` | A tour of the brain for someone new. |
| `/unitas:curate` | Tidies up: re-checks outdated topics against the code, merges duplicates, keeps CORE short. Opens a pull request. |

These happen on their own:

- At the start of a session the brain clone is updated (fast-forward only, never touching local edits) and the brief is loaded.
- When Claude opens a project file that a topic covers, it gets that topic once per session. `UNITAS_TOPICS=0` turns this off.
- In a chat that stays open for days, new heads-ups and teammates' news arrive with your next message. The brain is pulled in the background at most every 10 minutes. `UNITAS_PROMPT_CHECK=0` turns this off.
- If a session changed project code and nothing went into the brain, Claude offers to write the handoff before it stops. `UNITAS_REMINDER=0` turns this off.

### How changes get into the brain

The commands save through `node tools/src/cli.ts save`, which checks every changed file first. Secrets, tokens, email addresses, phone numbers, order IDs, oversized files and badly formatted entries stop the save, and nothing is committed.

Your own people page, journal and heads-ups go straight to `main`. Changes to shared files (CORE, topics, decisions, glossary, open questions) go to a branch and a pull request. A GitHub Action merges the routine ones by itself once the checks pass: a new topic, a topic you own, text added to someone else's topic, a new open question. Everything else waits for a teammate or their Claude to review it, for example rewording someone else's topic, changing CORE or a decision, or any change to the Unitas code. The rules are plain code in [tools/src/triage.ts](tools/src/triage.ts); no model decides what gets merged. Nobody approves their own change.

### Decision numbers

If two people record a decision at the same time, they would both pick the same next number. So numbers are reserved first. `node tools/src/cli.ts decision-number "Use Redis for sessions"` appends a line to `brain/decisions/numbers.md` and pushes it straight away. If the project keeps its own decision log (`decisions.projectLog` in the config, default `docs/decisions.md`), the number also stays above the highest one there.

## Optional extras

Everything below is off until you configure it. The workflows skip themselves when their secrets are missing. They expect a private brain repository: on public repositories GitHub blocks `pull_request_target` workflows by default, so the review cards and PR summaries wouldn't run there. All secrets and variables are listed in [.env.example](.env.example); set them with `gh secret set NAME --repo <owner>/my-team-brain` or under Settings > Secrets and variables > Actions.

**Discord feed.** Create a `#unitas-feed` and a `#unitas-review` channel, add a webhook to each (Edit Channel > Integrations > Webhooks), and store the URLs as `UNITAS_FEED_WEBHOOK` and `UNITAS_REVIEW_WEBHOOK`. Accepted changes then show up in the feed, and every brain pull request gets a card in the review channel that is updated as it moves on.

**Staleness check.** Every night, a workflow looks for topics and decisions whose code has changed since someone last verified them, lists them in `brain/STALE.md` (which every brief shows) and posts the list. It needs read access to the project through a deploy key:

```sh
ssh-keygen -t ed25519 -N "" -C unitas -f unitas_key
gh repo deploy-key add unitas_key.pub --repo <owner>/<project> --title "Unitas (read-only)"
gh secret set PROJECT_DEPLOY_KEY --repo <owner>/my-team-brain < unitas_key
rm unitas_key unitas_key.pub
```

**Nightly curate.** A Claude Code Action runs `/unitas:curate` every night and comments a summary on each new brain pull request. It runs on one teammate's Claude subscription rather than an API key, so check that this fits their plan. It never approves or merges anything.

```sh
claude setup-token
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo <owner>/my-team-brain
gh variable set UNITAS_CURATE_ID --body alice --repo <owner>/my-team-brain
gh variable set UNITAS_CURATE_NAME --body Alice --repo <owner>/my-team-brain
```

`claude setup-token` prints the token; paste it when `gh secret set` asks. Then go to Settings > Actions > General and tick "Allow GitHub Actions to create and approve pull requests" so the run can open its pull request.

**Review cards for project pull requests.** Copy [examples/project-discord.yml](examples/project-discord.yml) into the project repository as `.github/workflows/discord.yml` and follow the comments at the top of the file.

**Discord bot.** A bot that answers questions from the brain and the project code, lists open pull requests, and can review one when asked. It runs on any machine with Node and Claude Code. See [hub/README.md](hub/README.md).

## What to expect

A new brain is empty, and an empty brain gives Claude nothing to work with. It gets useful once the team has been running `/unitas:handoff` for a week or two and the first topics and decisions are in. On day one, run `/unitas:onboard`: on a new brain it offers to draft `CORE.md` and topics for the two or three central parts of the project from the code. Read the drafts before you approve them.

Some limits:

- It is built on GitHub: the GitHub CLI, pull requests and Actions. GitLab or Bitbucket would need changes.
- It works with Claude Code only.
- Claude follows the brain's rules most of the time, not always. Reviews and the end-of-session reminder catch most of the misses.
- Anyone who can push to the brain repository can change the hook code that runs on every teammate's machine. Give write access only to people you'd trust with that, and review changes to `tools/`, `integration/`, `hub/` and `.github/` like any other code. The auto-merge never merges them.
- The secret scanner only recognises common formats, and gitleaks runs in CI as a second check.
- CI runs on Linux and Windows. macOS should work the same, but it has seen less use.

## Updating

The hook code runs from your brain clone, so it updates whenever the clone is pulled. The slash commands come from the installed plugin. When those change, the brief says so, and you run:

```sh
claude plugin marketplace update unitas
claude plugin update unitas@unitas
```

To pull in a new Unitas release, merge this repository into your brain repository. Releases change `tools/`, `integration/`, `hub/`, `examples/` and `.github/`. If git reports a conflict in `brain/` or `unitas.config.json`, keep your own version.

```sh
git remote add upstream https://github.com/Memes4Phil/unitas-oss.git
git fetch upstream
git merge upstream/main --allow-unrelated-histories   # first time only; afterwards just git merge upstream/main
```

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

There's no build step and there are no runtime dependencies: Node 22.18+ runs the TypeScript directly, and the only dev dependencies are `typescript` and `@types/node`. The tests create throwaway git repositories and never touch the network.

## Support

Unitas is shared as is. Bug reports are welcome as [issues](https://github.com/Memes4Phil/unitas-oss/issues/new/choose); security problems go through private reporting, see [SECURITY.md](SECURITY.md). I don't take pull requests or feature requests. If you want something to work differently, change it in your own copy; [CONTRIBUTING.md](CONTRIBUTING.md) has the notes for that.

## License

[MIT](LICENSE)
