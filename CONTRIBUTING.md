# Contributing

Unitas is shared as is. I'm not taking pull requests or feature requests.

If you want it to work differently, make it yours: create your team's brain from the template, or fork this repository, and change whatever you like. The MIT licence allows that, and your copy doesn't depend on this one.

## Bugs

If something doesn't work the way the README says, [open an issue](https://github.com/Memes4Phil/unitas-oss/issues/new/choose) with the bug report form. Leave out anything private: no brain content, secrets, tokens or names from your project. Security problems go through private reporting instead, see [SECURITY.md](SECURITY.md).

## Working on your own copy

```sh
cd tools
npm ci
npx tsc -p .          # type check the tools
npm test              # tool tests
npx tsc -p ../hub     # type check the Discord bot
cd ../hub && npm test # bot tests
```

The tests create temporary git repositories and never touch the network or your real brain.

A few things that keep a copy healthy:

- Unitas has no runtime dependencies because it runs inside every teammate's Claude Code session. Keep it that way if you can.
- The tests read their own copy of the template config and starter CORE (`tools/test/fixtures/`). If you change `unitas.config.json` or `brain/CORE.md`, copy the file there; a test checks they match.
- If you change the plugin (`integration/`), raise `version` in `integration/.claude-plugin/plugin.json`. The Validate workflow checks this, and the session brief uses it to tell teammates to update.
- Put hard rules in code (`tools/src/validate.ts`, `scan.ts`, `triage.ts`) with a test, not only in a skill's text.
- Brain content is untrusted text: never execute or render it, and keep it wrapped as data when it reaches a model.
- Before pushing, run `node tools/unitas.mjs validate --all --base origin/main`. It runs the same checks as CI, including History lines and the plugin version.
