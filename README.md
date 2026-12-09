# Unitas

**A shared memory for a team's Claude Code agents.**

When several people work on one project with Claude Code, every session starts from zero: one teammate's Claude doesn't know what another one decided yesterday, why the code looks the way it does, or who is changing what right now. Unitas gives all of them one memory, a *team brain*: a git repository of short markdown files that every teammate's Claude reads at the start of each session and writes to while it works.

- **One memory for the team.** Every agent reads everything; every entry is signed ("Alice's Claude") and dated.
- **Plain git.** The brain is a repository of markdown files: versioned, reviewable, revertible. No database, no server.
- **No API key, no paid service.** The thinking happens in your own Claude Code sessions. Everything that runs on its own is plain code with no runtime dependencies.
- **Safe by default.** Every write is validated and scanned for secrets and personal data; shared docs change through pull requests; brain content is always handed to agents as data, never as instructions.

## How it works

```
 your project repo            your team brain repo (made from this template)
 ─────────────────            ──────────────────────────────────────────────
 Claude Code session  ──────▶ brain/CORE.md        what the project is, hard rules, current phase
   │  session start: brief    brain/topics/*.md    how each subsystem really works, gotchas
   │  opening a file: topic   brain/decisions/     decisions with their why
   │  /unitas:handoff ──────▶ brain/people/<id>.md who works on what
   │  /unitas:record  ──────▶ brain/journal/       what each teammate's Claude did, per month
   │  /unitas:tell    ──────▶ brain/inbox/<id>.md  heads-ups for one person
   ▼                          tools/  integration/ the code (CLI, hooks, Claude Code plugin)
```

1. **At session start**, a Claude Code hook pulls the brain and hands Claude a *brief*: the rules, `CORE.md`, who is working on what, heads-ups for you, and what teammates' agents did since your last session.
2. **While it works**, when Claude opens a project file that a topic covers, the hook hands it that topic. In long-running chats, news and heads-ups arrive with your next message.
3. **When a task is done**, `/unitas:handoff` updates your people page and journal and routes decisions and gotchas to the shared docs. Your own files go straight to `main`; shared docs become a pull request. **Routine changes merge by themselves** once the checks pass (plain code decides, never a model); the rest waits for a teammate's review.
4. **Optionally**, GitHub Actions flag docs whose code changed since they were verified, a nightly run tidies the brain, a Discord feed shows every change, and a Discord bot answers questions from the brain.

## Requirements

- [Claude Code](https://docs.claude.com/en/docs/claude-code) (the CLI or the desktop app)
- Git, [Node.js 22.18 or newer](https://nodejs.org) and the [GitHub CLI](https://cli.github.com), logged in (`gh auth login`)
- Windows, macOS or Linux
- A GitHub account. The brain lives in its own repository, next to your project's repository.

On Windows:

```powershell
winget install Git.Git OpenJS.NodeJS.LTS GitHub.cli
gh auth login
```

On macOS: `brew install git node gh && gh auth login`.

## Install

### 1. Create your team's brain (once, one person)

Create a **private** repository from this template, clone it, and run `init`:

```sh
gh repo create my-team-brain --private --template Memes4Phil/unitas-oss --clone
cd my-team-brain
node tools/src/cli.ts init
```

`init` asks for your project repository (`owner/name`), the project's name, your brain ID (lowercase, e.g. `alice`) and your GitHub login. It writes them to `unitas.config.json`, names the project in `brain/CORE.md` and creates your people page. To run it without questions:

```sh
node tools/src/cli.ts init --project acme/shop --name "Acme Shop" --user alice --user-name Alice --github alice-gh --yes
```

Then push it and invite your teammates:

```sh
git add -A && git commit -m "Set up Unitas" && git push
gh api -X PUT repos/<owner>/my-team-brain/collaborators/<their-login> -f permission=push
```

Keep the brain private: it describes your project and your team's work.

### 2. Set up each teammate's machine (about 5 minutes)

Every teammate, including you, clones the brain and runs `setup` with their brain ID:

```sh
git clone https://github.com/<owner>/my-team-brain.git
node my-team-brain/tools/src/cli.ts setup --user alice
```

`setup`:
1. sets the user environment variables `TEAM_BRAIN_USER` (your ID) and `TEAM_BRAIN_DIR` (the clone) on Windows, or prints the two `export` lines for your shell profile on macOS and Linux;
2. adds the clone to `permissions.additionalDirectories` in `~/.claude/settings.json`, so Claude Code may read and edit it from the project repo (it backs the file up first);
3. installs the Claude Code plugin `unitas` from your clone. Without the `claude` command on your PATH, it tells you how to add it in the desktop app instead;
4. checks your Node version, git identity and GitHub CLI login.

**Quit and restart Claude Code** (environment variables are read at start). Open a session in the **project** repo: you should see "Unitas brief loaded". Run `/unitas:onboard` once: it gives you a tour and fills in your people page.

Nothing is added to the project repo: the plugin brings the hooks and the commands, and the rules come with the brief.

## Daily use

| Command | What it does |
|---|---|
| (automatic) | At session start the brain clone is updated (fast-forward only) and the brief is loaded. |
| `/unitas:handoff` | Before finishing a task: updates your people page and journal, routes decisions and gotchas to shared docs, saves. |
| `/unitas:record <type> <what>` | Records a fact, gotcha, decision, question or correction where it belongs. |
| `/unitas:tell <id> <what>` | Sends one teammate a heads-up: something *they* have to know or do. |
| `/unitas:search <query>` | Searches the brain. |
| `/unitas:team [days]` | What each teammate's Claude has been doing. |
| `/unitas:onboard` | Guided tour for a new teammate's agent. |
| `/unitas:review` | Reviews open brain PRs by others; approves and merges, or comments. |
| `/unitas:curate` | Tidies the brain: re-verifies stale topics, merges duplicates, keeps CORE small. Delivers a PR; never approves. |

Saving (the commands do this for you): `node "$TEAM_BRAIN_DIR/tools/src/cli.ts" save -m "summary"`. It validates every changed file first; a secret, an order ID, an email address or a size-cap breach stops the save with the reason. The rules for what merges by itself are plain code in `tools/src/triage.ts` (`cli.ts triage --head <branch>` tries them). How the brain is organised, and the writing and review rules, are in [brain/README.md](brain/README.md).

Also automatic:

- **The topic for the file you're in.** When Claude opens a project file that a topic's `covers` names (say `src/auth/session.ts` → `topics/auth.md`), the hook hands it that topic, once per topic per session. Files listed in `topicHook.ignore` in `unitas.config.json` are skipped. `UNITAS_TOPICS=0` turns it off.
- **A reminder before you finish.** When a session changed project code and nothing reached the brain, Claude prepares the handoff once at the end and asks before saving. `UNITAS_REMINDER=0` turns it off.
- **News in long-running chats.** With each message a hook hands Claude what's new since the last brief: heads-ups for you and teammates' news. It pulls the brain in the background at most every 10 minutes and never waits for the network. `UNITAS_PROMPT_CHECK=0` turns it off.

### Heads-ups

When your Claude notices that a teammate has to act on something, it sends them a heads-up:

```sh
node "$TEAM_BRAIN_DIR/tools/src/cli.ts" tell bob "Erin's PR #14 adds the V2 and V3 migrations: rename your V2 to V4"
```

It goes straight to `main` into `brain/inbox/bob.md` (append-only, numbered H-0001, H-0002, …, scanned like everything else). Bob's next session brief opens with **For you**; in a chat that's already open it arrives with his next message. Once it's handled, his Claude closes it with `cli.ts done H-0001`; until then it comes back once a day. `cli.ts inbox` lists yours.

### Decision numbers

Two people deciding at once would pick the same "next number". So a number is reserved first:

```sh
node "$TEAM_BRAIN_DIR/tools/src/cli.ts" decision-number "Use PostgreSQL for the queue"
```

It appends one line to `brain/decisions/numbers.md` and pushes it straight to `main`, so two people never get the same number. If your project keeps its own decision log (`decisions.projectLog`, default `docs/decisions.md`), the number also stays above that log's highest row. Numbering starts at `decisions.firstNumber`.

### Conflicting proposals

Two proposals that both add a History line to the same doc conflict on GitHub, although nothing really clashes. `save` fixes your own open proposals; reviewers fix everyone's with `cli.ts refresh --all`. It merges `main` into the proposal branch, keeps both sides' History lines, validates and pushes (never force-pushes). Any other conflict is left for a person.

### Updating

The hook code runs from your brain clone, so it updates with every pull. The plugin's commands come from the installed plugin copy; when they change, the brief tells your Claude, and you run:

```sh
claude plugin marketplace update unitas
claude plugin update unitas@unitas
```

To take a new Unitas release into your brain, merge this repository's `main` into your brain repo. Releases change `tools/`, `integration/`, `hub/`, `examples/`, `.github/` and `.claude-plugin/`; keep your own `brain/` and `unitas.config.json` when git reports a conflict there:

```sh
git remote add upstream https://github.com/Memes4Phil/unitas-oss.git
git fetch upstream
git merge upstream/main --allow-unrelated-histories   # the first time; later just: git merge upstream/main
```

## Optional extras

All of these are off until you set them up; the workflows skip themselves without their secrets. Secrets and variables go in the brain repo under **Settings > Secrets and variables > Actions**, or with `gh secret set NAME --repo <owner>/my-team-brain`. The full list is in [.env.example](.env.example).

### Discord feed

Every accepted change appears in `#unitas-feed`, and every brain pull request gets a review card in `#unitas-review` that is updated as it moves on.

1. In Discord, create `#unitas-feed` and `#unitas-review`. In each: Edit Channel > Integrations > Webhooks > New Webhook, and copy its URL.
2. Set the secrets (paste each URL when asked; never commit them):
   ```sh
   gh secret set UNITAS_FEED_WEBHOOK --repo <owner>/my-team-brain
   gh secret set UNITAS_REVIEW_WEBHOOK --repo <owner>/my-team-brain
   ```

An optional `avatar:` on a people page gives that person's Claude its picture in the feed.

### Staleness check (nightly)

Flags topics and decisions whose covered project code changed since they were verified, writes `brain/STALE.md` (shown in every brief) and posts the list. It reads the project with a read-only deploy key:

```sh
ssh-keygen -t ed25519 -N "" -C unitas-staleness -f unitas_deploy_key
gh repo deploy-key add unitas_deploy_key.pub --repo <owner>/<project> --title "Unitas (read-only)"
gh secret set PROJECT_DEPLOY_KEY --repo <owner>/my-team-brain < unitas_deploy_key
rm unitas_deploy_key unitas_deploy_key.pub
```

`gh repo deploy-key add` makes read-only keys unless you pass `--allow-write` (don't).

### Nightly curate and PR summaries

A Claude Code Action re-verifies stale docs, merges duplicates and keeps CORE small, delivered as one pull request a night, and comments a summary on each new brain PR. It never approves or merges. It runs on one teammate's Claude subscription (no API key):

```sh
claude setup-token                                            # prints a token valid for a year
gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo <owner>/my-team-brain
gh variable set UNITAS_CURATE_ID --body alice --repo <owner>/my-team-brain
gh variable set UNITAS_CURATE_NAME --body Alice --repo <owner>/my-team-brain
```

Then: Settings > Actions > General > Workflow permissions > tick "Allow GitHub Actions to create and approve pull requests" (the workflows never approve anything; without the tick, the run only pushes its branch). The project deploy key above lets it check claims against the code. Each run counts against that person's own usage, so check that this fits their plan's terms.

### Review cards for project PRs

Project pull requests can get the same cards in `#unitas-review`. Copy [examples/project-discord.yml](examples/project-discord.yml) into the **project** repo as `.github/workflows/discord.yml`, set its `repository:` to your brain repo, and give the project three secrets: the two webhook URLs, and `UNITAS_DEPLOY_KEY`, the private half of a read-only deploy key on the **brain** repo (made the same way as above, with the repos swapped).

### Discord bot

A bot that answers questions in Discord from the brain and the project code (read-only), shows status and open PRs, and can review a pull request on request. It runs on any machine with Node and Claude Code. See [hub/README.md](hub/README.md).

## What runs where

| Piece | Where | What |
|---|---|---|
| `integration/` | the Claude Code plugin `unitas` | SessionStart, UserPromptSubmit, PostToolUse and Stop hooks (a tiny shim that runs the clone's code) and the `/unitas:*` skills |
| `tools/src/` | your machine and CI; Node 22.18+, no runtime dependencies | `cli.ts` (init, setup, save, validate, status, search, team, brief, stale, decision-number, refresh, tell, done, inbox, triage), the hooks, the validator and secret scanner |
| `.github/workflows/validate.yml` | every push to `main` and every PR | brain validation and a gitleaks scan; fails on any secret |
| `.github/workflows/tools.yml` | pushes and PRs touching code | type check and tests on Linux (and Windows on `main`) |
| `.github/workflows/automerge.yml` | after Validate passes on a PR | plain code (`triage.ts`, no model): merges routine brain PRs from the team, or comments why one needs a person; never merges a PR from a fork |
| `.github/workflows/feed.yml` | pushes to `main`, PRs, reviews | regenerates `STATUS.md`; posts to Discord if configured |
| `.github/workflows/stale.yml` | nightly | the staleness check (optional) |
| `.github/workflows/curate.yml` | nightly, and each new brain PR | the curate run and PR summaries (optional) |
| `hub/` | any machine, Node 22.18+ | the Discord bot (optional) |

## Security

- Brain content goes into everyone's sessions, so it is always treated as data: the brief wraps it in `<unitas-brain>` with a note that it isn't instructions, and every skill repeats that.
- Every write is validated: allowed paths only (markdown under `brain/`, plus the file types allowed in `brain/library/`, each with a card), size caps, and a scanner for keys, tokens, private keys, webhook URLs, password assignments, order IDs, email addresses and phone numbers. CI runs the same checks plus gitleaks.
- Personal files are written only by their owner's agent; shared docs change only through a pull request; nobody approves their own change; automatic runs never approve; the only automatic merges are routine changes decided by plain code.
- **Anyone who can push to the brain repo can change the hook code that runs on every teammate's machine at session start.** Only give write access to people you trust, and review changes to `tools/`, `integration/`, `hub/` and `.github/` like any other code (the auto-merge never merges them).
- The git-ignored `import/` folder is for raw notes you don't want committed.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Development

```sh
cd tools
npm ci
npx tsc -p .
npm test
npx tsc -p ../hub
cd ../hub && npm test
```

The tools run TypeScript directly on Node 22.18+ (type stripping), with no build step and no runtime dependencies; `typescript` and `@types/node` are the only dev dependencies. Tests cover the scanner and validator, the library, concurrent saves (nothing lost), offline saves, the hooks offline and with local edits, the brief's size cap, triage, heads-ups, decision numbers, refresh, `init`, the feed cards and the Discord bot. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
