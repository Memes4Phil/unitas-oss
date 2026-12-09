# Security

Unitas runs hook code on every teammate's machine at the start of each Claude Code session and passes text written by others into agents' context, so security problems count as bugs I want to hear about.

## Reporting

Please don't open a public issue for a security problem. Use private reporting instead: [report a vulnerability](https://github.com/Memes4Phil/unitas-oss/security/advisories/new) on the Unitas repository. Say what you found, how to reproduce it and what an attacker could do with it. I'll look at it as soon as I can.

## What counts

- Brain content, pull requests or Discord messages making an agent or the bot act on instructions (prompt injection that leads to actions, not just text).
- Ways around the validator or the secret scanner that let secrets or personal data into the brain.
- The auto-merge or the bot's review merging something that the rules say needs a person.
- A workflow running a pull request's code with secrets.

## What doesn't

- Anyone with write access to a brain repository can change the hook code that teammates run. That is how it's designed, and the README says so. Only give write access to people you trust.
- The secret scanner catches common formats only. It's a safety net, not a guarantee.
