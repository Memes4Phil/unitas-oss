# Security policy

Unitas runs hook code on every teammate's machine at the start of each Claude Code session and passes text written by others into agents' context, so security reports matter to us.

## Reporting a vulnerability

Please **don't open a public issue**. Use GitHub's private vulnerability reporting instead: the **Security** tab of this repository > **Report a vulnerability**. Include what you found, how to reproduce it and what an attacker could do with it.

You'll get an answer within a week. Once a fix is released, we credit you in the changelog unless you'd rather not be named.

## In scope

- Ways for brain content, pull requests or Discord messages to make an agent or the bot act on instructions (prompt injection that leads to actions, not just text).
- Ways around the validator or the secret scanner that let secrets or personal data into the brain.
- Ways for the auto-merge or the bot's review to merge something that the rules say needs a person.
- Anything in the workflows that runs a pull request's code with secrets.

## Good to know

- Anyone with write access to a brain repo can change the hook code that teammates run; that is by design and documented, not a vulnerability. Only give write access to people you trust.
- The secret scanner catches common formats; it is a safety net, not a guarantee.
