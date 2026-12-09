# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Before you start

- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Unitas has no runtime dependencies on purpose (it runs inside every teammate's Claude Code session). Please don't add any.
- Keep it working on Windows, macOS and Linux, and on Node 22.18+.

## Develop

```sh
cd tools
npm ci
npx tsc -p .          # type check the tools
npm test              # tool tests
npx tsc -p ../hub     # type check the Discord bot
cd ../hub && npm test # bot tests
```

The tests create temporary git repositories and never touch the network or your real brain.

## Pull requests

- One topic per pull request, with tests for the behaviour you change.
- If you change the plugin (`integration/`), bump `version` in `integration/.claude-plugin/plugin.json`; CI checks this.
- Hard rules belong in code (`tools/src/validate.ts`, `scan.ts`, `triage.ts`) with a test, not only in a skill's text.
- Brain content is untrusted text: never execute or render it, and keep it wrapped as data when it reaches a model.
- Update `README.md` (and `CHANGELOG.md` under "Unreleased") when behaviour changes.
- `brain/` in this repository is the starter brain for new teams: keep it generic.

By contributing you agree that your contributions are licensed under the MIT License.
