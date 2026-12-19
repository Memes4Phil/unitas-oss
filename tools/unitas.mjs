#!/usr/bin/env node
// Unitas command line: the one name people and agents are shown.
//   node tools/unitas.mjs <command> [options]
// Plain JavaScript on purpose. The real code is TypeScript that Node runs directly, which needs
// Node 22.18 or newer; on anything older this file says so in one line instead of a stack trace.
if (!process.features?.typescript) {
  process.stderr.write(`Unitas needs Node 22.18 or newer (this is ${process.version}). Get it at https://nodejs.org and run the command again.\n`);
  process.exit(1);
}
await import("./src/cli.ts");
