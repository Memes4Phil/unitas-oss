# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-09

First public release.

- Team brain template: starter `brain/` with the writing and review rules.
- `init` command: fills in `unitas.config.json`, names the project and creates the first people page.
- `setup` command: environment variables, Claude Code settings and the `unitas` plugin on each machine.
- Claude Code plugin: session brief, topic hand-over per file, news and heads-ups in open chats, end-of-session reminder; `/unitas:handoff`, `record`, `tell`, `search`, `team`, `onboard`, `review`, `curate`.
- Validation and secret scanning on every save and in CI (plus gitleaks).
- Auto-merge of routine brain changes by plain-code rules; everything else waits for a person.
- Optional: Discord feed and review cards, nightly staleness check, nightly curate on a Claude subscription, Discord bot.
