# Unitas hub: the Discord bot

The bot answers the team in Discord. Ping it, reply to it or DM it, and Claude Code answers:
- **from the team brain** (read-only copy), with the files it used and how sure the brain is;
- **from the project code** (read-only clone of the project repo's default branch), with file paths and symbols, for "how does X work?";
- **from general knowledge** for anything else (programming, tools, explanations…), marked as such. General knowledge never fills a gap about the project: then it says the brain doesn't know.

**In `#unitas` everyone talks to it together.** When you ping it there, it reads the last 40 messages of the channel, so it knows who asked what and can refer to what others wrote, even people who didn't ping it. Discord's own history is its memory: nothing extra is stored, and it survives restarts. `@Unitas reset` or `/reset` there hides everything before that point. Set the channels with `UNITAS_BOT_CHANNELS` (default `unitas`).

**Everywhere else** (other channels, DMs) it only sees what you send it, and remembers your private conversation for 30 minutes.

Slash commands in the team server:

| Command | What | AI? |
|---|---|---|
| `/ask question:…` | Ask the brain anything | yes |
| `/search query:…` | Find words in the brain | no, instant |
| `/status` | Who is working on what | no |
| `/team days:7` | What everyone's Claude did lately | no |
| `/review pr:37` (`repo:brain` or `repo:project` only if both repos have an open #37) | Unitas reviews a pull request for you, like `/unitas:review` | yes |
| `/prs` (or `@Unitas open prs`) | The open pull requests of both repos and who still has to review them, live from GitHub | no |
| `/reset` | Forget the conversation | no |

**PR numbers.** The brain and the project each count their pull requests from 1, so brain PR #30 and project PR #30 are different PRs. Without a repo, `/review 30` takes the one that is open; if both or neither are open, Unitas says what each one is instead of guessing. A question about PRs or reviews (`@Unitas is #30 merged?`) reaches it with the live list of open PRs from GitHub, so it doesn't answer from out-of-date notes.

**Reviews.** `/review 37` or `@Unitas review project 17` has Unitas review a pull request for you, the same way `/unitas:review` does in your own Claude Code: it reads the whole diff and the changed files at the PR's commit, checks code claims against the project's `main`, and checks decisions, open questions and the writing rules (brain/README.md, Review and approval). If everything passes it approves, signed "Approved by Unitas for <you>", and squash-merges a brain PR; a project PR the author merges. Otherwise it comments what it found. A review takes a few minutes.

It runs on any PC with Node and Claude Code (one teammate's, or a small server) and answers while that PC is on and the bot window is open.

## How it stays safe

- **Only the team server.** It answers in the server in `DISCORD_GUILD_ID` (keep it to the team) and in DMs, and ignores other servers. The people pages (`discord:`) give it people's names and brain IDs.
- **Read-only, inside the brain only** (for reviews too). Claude Code runs with these options:
  - `--safe-mode`: none of the PC owner's own `CLAUDE.md`, skills, plugins, hooks or agents reach the bot;
  - `--restricted`: no shell or code tools, no web fetch, no user/project settings or plugins, file tools confined to the working folder;
  - `--strict-mcp-config`: no MCP servers;
  - `--tools Read,Grep,Glob`;
  - `--permission-prompts none`: anything that would need a permission is denied.
- **Its own clean clones**: the brain in `%LOCALAPPDATA%\unitas-bot\brain`, and the project code in `%LOCALAPPDATA%\unitas-bot\project` (added with `--add-dir`, read-only too). They hold only committed files: no `import/` dumps, no `.env`, nothing from the git-ignored `data/private/` or `deploy/private/`. Both are reset to `origin/main` before answers (at most once a minute). They use this PC's git login. `UNITAS_BOT_CODE=0` leaves the code out.
- **The question goes in on stdin**, never on a command line. Brain content and questions are treated as data; the system prompt says so, and tells Claude never to output secrets or confidential data.
- **Shared channels only where agreed.** Only in the `UNITAS_BOT_CHANNELS` channels does it read messages it wasn't pinged in, and only when someone pings it. Everything said there then goes to Claude, so: totals only, never confidential raw data, and say so in the channel description. DMs never mix into a shared channel.
- **No pings:** answers can't @everyone, @role or @user (`allowed_mentions: none`).
- **Reviews: the model reads, the code acts.** For `/review`, Claude Code stays read-only (same options as above) on a checkout of the PR in the bot's own folder; it only writes findings and a verdict. The bot's code then does the GitHub part, and approves only if its own checks pass too, whatever Claude says:
  - for a project PR, the person asking wrote none of the change: not the branch, the PR, any commit or a `Brain-Agent` line (a refresh merge of main doesn't count). The author of a brain PR may ask Unitas; then the approval says "asked by the author". Unitas knows who is asking from the `discord:` name in the people pages. If the commits can't be read, there is no review;
  - GitHub gave the full list of changed files (all pages, matching its own count); otherwise it only comments;
  - every check on the PR is green;
  - the PR didn't get a new commit during the review (the approval and the merge are pinned to the reviewed commit);
  - it touches nothing Unitas may never approve: Unitas code (`tools/`, `hub/`, `integration/`), workflows (`.github/`), config, or the review rules (`brain/README.md`); in the project repo workflows and `CLAUDE.md`. A PR can't talk Unitas into approving a change to Unitas.
  
  Otherwise it comments. Text in a PR that addresses agents is reported, not followed.
- **Limits:** one question or review at a time, 20 questions per person per hour (`UNITAS_BOT_PER_HOUR`), 3 minutes per answer; 6 reviews per person per hour (`UNITAS_BOT_REVIEWS_PER_HOUR`), 10 minutes per review.
- No dependencies: plain Node (REST via `fetch`, gateway via the built-in `WebSocket`).

**Cost and terms:** answers use the subscription of whoever is logged in to Claude Code on that PC (Claude Code logged in on this PC), for questions from the whole team. Check that this fits your plan's terms, and keep the hourly limit low.

## Set up (once, about 10 minutes)

**1. Create the Discord application** at https://discord.com/developers/applications:
- **New Application**, name it `Unitas`.
- **General Information**: copy the **Application ID**.
- **Bot**: **Reset Token** and copy it, and keep it secret. Under Privileged Gateway Intents, switch on **Message Content Intent** only (for reading `#unitas`; without it, other people's messages arrive empty and the bot says so in its window). Leave Presence and Server Members off.

**2. Invite it to the team server.** Open this URL with your Application ID in place of `APP_ID`:

```
https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot+applications.commands&permissions=274877975552
```

It asks only for View Channels, Send Messages, Send Messages in Threads and Read Message History.

**3. Get the server ID.** In Discord: User Settings > Advanced > **Developer Mode** on. Then right-click the server icon > **Copy Server ID**.

**4. Fill in `hub/.env`** (git-ignored; never commit it):

```powershell
cd $HOME\dev\unitas\hub; Copy-Item .env.example .env; notepad .env
```

Set `DISCORD_TOKEN`, `DISCORD_APP_ID` and `DISCORD_GUILD_ID`.

**4b. For `/review` (optional): a GitHub token.** Unitas approves, comments and merges with it, so it decides whose name is on its reviews. Best: a separate GitHub account for Unitas (for example `unitas-bot`), added as a collaborator to both repos; then its approvals show as its own, and it can review anyone's PR. With your own account it can't approve your PRs (GitHub refuses approving your own; it then posts the review as a comment and still squash-merges a brain PR that passed; the signed comment records who it was for, but the Discord card shows it as merged without an approving review). Accept both invitations as that account, then make a **classic token** for it (Settings > Developer settings > Tokens (classic)) with only the `repo` scope and a 90-day expiry. A fine-grained token doesn't work here: it can't reach repos that belong to another person's account. Since Unitas's account is a collaborator on just these two repos, `repo` covers only them. Put it in `.env` as `UNITAS_BOT_GITHUB_TOKEN`. Without it, `/review` says reviews aren't set up.

**5. Check the setup.** It clones the brain and the project code, tests the token, registers the slash commands, and asks Claude one test question:

```powershell
cd $HOME\dev\unitas\hub; node src/bot.ts --check
```

## Run

```powershell
cd $HOME\dev\unitas\hub; node src/bot.ts
```

Leave the window open; `Ctrl+C` stops it. The window logs who asked (name and length only) and any errors. If the bot shows as offline in Discord, the window is closed or the PC is asleep.

Want it to start with Windows? Use Task Scheduler: "At log on", program `node`, arguments `src/bot.ts`, start in `C:\Users\<you>\dev\unitas\hub`.

## Problems

| Problem | Fix |
|---|---|
| `missing DISCORD_TOKEN…` | Step 4 |
| "the bot token is wrong (4004)" | Reset the token (step 1) and update `.env` |
| Slash commands don't show | Check `DISCORD_GUILD_ID` and that the invite (step 2) included `applications.commands`; restart Discord |
| "Claude Code isn't installed or isn't on PATH" | Install Claude Code and log in once (`claude`), or set `CLAUDE_PATH` in `.env` |
| "shared channel "unitas" not found" | Create `#unitas` on the server (or set `UNITAS_BOT_CHANNELS`), then restart the bot |
| In `#unitas` it doesn't know what others wrote | Turn on **Message Content Intent** (Bot page in the developer portal) and restart the bot |
| Answers are slow | Each answer is a full Claude Code run (about 15–40 s); questions queue one at a time |
| `/review` says reviews aren't set up | Step 4b |
| Unitas approved as a comment | The token's account wrote that PR; use a separate account for Unitas (step 4b) |

## Development

```powershell
cd $HOME\dev\unitas\hub; npm test
```

The tests cover splitting messages, config, the Claude Code call (faked: restricted flags, stdin, conversations, limits, timeouts), the gateway (identify, dispatch, resume, fatal close), REST (rate limits, no pings) and the event handling (mentions, DMs, other servers, slash commands). Type check: `..\tools\node_modules\.bin\tsc -p .` after `npm ci` in `tools/`.

