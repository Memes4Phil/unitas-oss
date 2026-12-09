# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
