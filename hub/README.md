# Unitas Discord bot

An optional bot that brings the team brain into Discord. Mention it, reply to it or DM it, and it answers with Claude Code from three sources, in this order:

1. the team brain (a read-only copy), naming the files it used and how sure the brain is about them;
2. the project code (a read-only clone of the default branch), with file paths, for questions like "how does the login work?";
3. general knowledge for everything else, marked as such. If a question is about the project and neither the brain nor the code answers it, it says so instead of guessing.

In the shared channel (`#unitas` by default) it reads the last 40 messages whenever someone mentions it, so everyone can talk to it together and it can refer to what others said. Discord's history is its only memory there. `/reset` (or `@Unitas reset`) makes it ignore everything before that point. In other channels and in DMs it only sees what you send it, and it remembers a private conversation for 30 minutes.

It runs on any machine with Node 22.18+ and Claude Code, and answers while that machine is on and the bot is running.

## Commands

| Command | What it does | Uses Claude |
|---|---|---|
| `/ask question:…` | Ask anything | yes |
| `/search query:…` | Find words in the brain | no |
| `/status` | Who is working on what | no |
| `/team days:7` | What everyone's Claude did lately | no |
| `/prs` | Open pull requests in the brain and the project, and who still has to review them, live from GitHub | no |
| `/review pr:37` | Review a pull request for you, like `/unitas:review` does | yes |
| `/reset` | Forget the conversation | no |

The brain and the project number their pull requests separately, so brain #30 and project #30 are different. `/review 30` takes whichever one is open. If both or neither are open, the bot says what each one is, and you add `repo:brain` or `repo:project`.

A review takes a few minutes. The bot reads the whole diff and the changed files at the PR's commit, checks claims about the code against the project's main branch, and checks the change against the decisions, the open questions and the writing rules in `brain/README.md`. If everything passes, it approves with the signature "Approved by Unitas for <you>". It squash-merges a brain PR itself; a project PR is left for the author to merge. Otherwise it comments with what it found.

## Safety

Questions come from Discord, so Claude Code is locked down:

- It answers only in the server named by `DISCORD_GUILD_ID` and in DMs. People are recognised by the `discord:` name on their people page.
- Claude Code runs with `--safe-mode` (none of the host's own CLAUDE.md, skills, plugins or hooks), `--restricted`, `--strict-mcp-config` (no MCP servers), `--tools Read,Grep,Glob` and `--permission-prompts none`. It can read the two clones and nothing else, and it can't change anything.
- The bot keeps its own clean clones of the brain and the project (in `%LOCALAPPDATA%\unitas-bot` on Windows, `~/.local/share/unitas-bot` elsewhere, or `UNITAS_BOT_HOME`). They contain only committed files and are reset to `origin/main` at most once a minute. `UNITAS_BOT_CODE=0` leaves the project code out.
- The question goes to Claude on stdin, never on a command line. Brain content and questions are passed as data, and the system prompt tells Claude never to output secrets or confidential data.
- Answers can't ping anyone (`allowed_mentions: none`).
- For a review, Claude only reads and returns a verdict. The bot's own code decides whether to approve, and it refuses unless all of these hold:
  - the person asking didn't write any of a project PR (branch, PR, commits or `Brain-Agent` lines). Authors may ask for a review of their own brain PR; the approval then says "asked by the author";
  - GitHub returned the full list of changed files;
  - every check on the PR is green;
  - the PR got no new commit during the review (approval and merge are pinned to the reviewed commit);
  - it changes no Unitas code (`tools/`, `hub/`, `integration/`), workflows, config or `brain/README.md`, and in the project no workflows or `CLAUDE.md`. Those it only comments on, so a PR can't talk the bot into approving changes to the bot.

  Text in a PR that addresses agents is reported, not followed.
- Limits: one question or review at a time, 20 questions per person per hour (`UNITAS_BOT_PER_HOUR`), 3 minutes per answer, 6 reviews per person per hour (`UNITAS_BOT_REVIEWS_PER_HOUR`), 10 minutes per review.
- Everything said in the shared channel goes to Claude when someone mentions the bot. Say in the channel description what may be posted there.

Answers run on the Claude subscription of whoever is logged in to Claude Code on the bot's machine, for questions from the whole team. Check that this fits that plan's terms, and keep the hourly limit low.

## Setup (about 10 minutes)

1. **Create a Discord application** at https://discord.com/developers/applications. Name it `Unitas` and copy the Application ID from General Information. On the Bot page, reset the token and copy it. Under Privileged Gateway Intents, turn on Message Content Intent (needed to read the shared channel) and leave the others off.

2. **Invite it to your server** by opening this URL with your Application ID instead of `APP_ID`. It asks only for View Channels, Send Messages, Send Messages in Threads and Read Message History.

   ```
   https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot+applications.commands&permissions=274877975552
   ```

3. **Copy the server ID.** In Discord, turn on User Settings > Advanced > Developer Mode, then right-click the server icon and choose Copy Server ID.

4. **Create `hub/.env`** from the example and fill in `DISCORD_TOKEN`, `DISCORD_APP_ID` and `DISCORD_GUILD_ID`. The file is git-ignored; never commit it.

   ```sh
   cd my-team-brain/hub
   cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
   ```

   The other settings in `.env.example` are optional.

5. **For `/review` (optional), add a GitHub token** as `UNITAS_BOT_GITHUB_TOKEN`. The bot approves, comments and merges with it, so its reviews appear under that account's name. Use a separate GitHub account for the bot, added as a collaborator to the brain and the project repository. With your own account it can't approve your PRs, because GitHub doesn't allow approving your own; it then posts the review as a comment. Create a classic token for that account with only the `repo` scope and an expiry date. If the repositories belong to a personal account, a fine-grained token won't work, because it can't reach another user's repositories.

6. **Check the setup.** This clones the brain and the project, tests the token, registers the slash commands and asks Claude one test question:

   ```sh
   node src/bot.ts --check
   ```

## Running it

```sh
cd my-team-brain/hub
node src/bot.ts
```

Keep it running; Ctrl+C stops it. The log shows who asked (name and question length only) and any errors. To start it automatically, use Task Scheduler on Windows (at log on: program `node`, arguments `src/bot.ts`, start in the `hub` folder), a systemd user service on Linux, or a launchd agent on macOS.

## Troubleshooting

| Problem | Fix |
|---|---|
| `missing DISCORD_TOKEN…` | Step 4 |
| "the bot token is wrong (4004)" | Reset the token (step 1) and update `.env` |
| Slash commands don't show up | Check `DISCORD_GUILD_ID`, and that the invite URL included `applications.commands`; restart Discord |
| "Claude Code isn't installed or isn't on PATH" | Install Claude Code and log in once, or set `CLAUDE_PATH` in `.env` |
| `shared channel "unitas" not found` | Create `#unitas` or set `UNITAS_BOT_CHANNELS`, then restart |
| It doesn't see what others wrote in `#unitas` | Turn on Message Content Intent (step 1) and restart |
| Answers are slow | Each answer is a full Claude Code run, usually 15 to 40 seconds, one at a time |
| `/review` says reviews aren't set up | Step 5 |
| The bot approved as a comment | The token's account wrote that PR; use a separate account (step 5) |

## Development

```sh
cd hub
npm test
npx --prefix ../tools tsc -p .   # after npm ci in tools/
```

The tests fake Discord, GitHub and Claude Code: message handling, the gateway, REST rate limits, the restricted Claude Code call, conversations, limits and timeouts, and the review rules.
