# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

Plugin version 0.2.0. Changes from a review in which simulated users ran every step in a sandbox.

### Works with any coding agent
- `node tools/unitas.mjs brief` is the full session start as plain text: it updates the clone, shows heads-ups and what is new, and remembers where you were. Any agent that can run a command can use it.
- `setup` connects every agent it finds: the Claude Code plugin as before, and a short instruction block for Codex, Gemini CLI and Copilot CLI in their own instructions file (backed up first). It prints the block for everything else. Without Claude Code it writes nothing under `~/.claude`.
- The skills have a `name`, say what to do when no brief was loaded, and no longer assume Claude. Generated text says "Alice's agent"; entries are signed with the real agent's name ("Alice's Claude", "Bob's Codex").
- `tools/unitas.mjs` is the command people and agents are shown. On a Node that is too old it says so in one line. `tools/src/cli.ts` keeps working.

### Fixed
- The brief, the topic notes and the reminder appeared in any repository whose remote merely contained the project's name. Repositories are now matched by their exact `owner/name`.
- A save said "it merges by itself" and ended without an error when no pull request had been opened. It now says the pull request was not opened, prints the link and ends with an error.
- A push that GitHub refused (a protected `main`, or no write access) was reported as "offline?" or "main kept changing". Save, tell, done and decision-number now say what happened and stop at once.
- The first push of a new brain failed validation, and two tests failed in every brain where `init` had run.
- The same person saving from two machines could end in a conflict that no later save got past. Their own journal and people page are now merged by themselves.
- A journal that reached its size cap blocked every handoff until the next month. It continues in `<id>.2.md`.
- The end-of-session reminder fired after pulling teammates' commits, and stayed silent after any small brain commit.
- A missing git identity, a locked clone and a sandbox that may not write ended in stack traces. They are one line each now.
- `--key=value` was cut at a second `=`; `--` now ends the options.
- The first brief of a new brain called the template commit and your own setup commit "updates from teammates".

### Changed
- `init` finds the brain repository and your GitHub login itself, and offers to commit, push and set up the machine (`--yes` does it without asking). It prints the lines teammates need.
- `setup` creates a missing people page, tells "GitHub CLI not installed" from "not logged in", marks only must-fix lines with `!`, and warns before replacing another brain.
- In a brain with one member, that member's changes merge by themselves. Onboarding saves the first topics before CORE, so day one shows something.
- A change by someone who doesn't own a topic may not alter its `owners` or `covers`. A file may not start with a second frontmatter block or contain the brief's wrapper tags.
- The scanner also recognises Stripe, GitLab, npm, Hugging Face and SendGrid tokens, Bearer tokens and `...PASSWORD=`-style variables, and checks the save's summary.
- `project.remotePattern` is no longer written and only counts when it is an `owner/name` of its own (a fork or mirror).
- README: a "Works with" table, what setup changes on your machine and how to undo it, a tested way to update, and the requirement that the brain's `main` accepts direct pushes.
- The Discord bot has no hourly limits any more; `UNITAS_BOT_PER_HOUR` and `UNITAS_BOT_REVIEWS_PER_HOUR` are gone.

### Earlier in this cycle

- Shared as is: bug reports only, no pull requests or feature requests (CONTRIBUTING.md, SECURITY.md, README).
- Removed the Dependabot config and the feature-request and pull-request templates; issues use the bug report form.

## [0.1.1] - 2026-12-09

- `setup` also saves the brain ID and clone path in `~/.unitas/setup.json`. The hooks and commands fall back to it, so Claude Code apps started outside a shell on macOS and Linux find the brain.
- Saving never opens a pull request on the template's placeholder repo; the session brief and `setup` warn when `init` hasn't been run.
- `init` refuses names that would break people pages or signatures.
- `/unitas:onboard` creates a missing people page and offers to draft CORE and the first topics on a new brain.
- Review cards no longer assume the team runs the Discord bot.
- README and the bot's README rewritten.

## [0.1.0] - 2026-12-09

First public release.

- Team brain template: starter `brain/` with the writing and review rules.
- `init` command: fills in `unitas.config.json`, names the project and creates the first people page.
- `setup` command: environment variables, Claude Code settings and the `unitas` plugin on each machine.
- Claude Code plugin: session brief, topic hand-over per file, news and heads-ups in open chats, end-of-session reminder; `/unitas:handoff`, `record`, `tell`, `search`, `team`, `onboard`, `review`, `curate`.
- Validation and secret scanning on every save and in CI (plus gitleaks).
- Auto-merge of routine brain changes by plain-code rules; everything else waits for a person.
- Optional: Discord feed and review cards, nightly staleness check, nightly curate on a Claude subscription, Discord bot.
