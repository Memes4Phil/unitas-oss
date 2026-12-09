// Fake secrets are built from pieces at run time, so no scanner (ours or gitleaks) sees a real-looking one in the source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../src/scan.ts";
import { walk, read } from "../src/brain.ts";
import { codeRoot } from "../src/config.ts";
import { isBinaryLibraryFile } from "../src/validate.ts";
import { join } from "node:path";

const r = (n: number, chars = "aB3dE5gH7j") => Array.from({ length: n }, (_, i) => chars[i % chars.length]).join("");

const SHOULD_CATCH: [string, string][] = [
  ["github-token", `token ${"gh" + "p_"}${r(36)}`],
  ["github-token", `${"github" + "_pat_"}${r(60)}`],
  ["anthropic-key", `CLAUDE_CODE_OAUTH_TOKEN is ${"sk-" + "ant-oat01-"}${r(40)}`],
  ["sk-key", `DASHSCOPE key ${"s" + "k-"}${r(32)}`],
  ["aws-key", `${"AK" + "IA"}${"ABCDEFGHIJ234567"}`],
  ["google-key", `${"AI" + "za"}${r(35)}`],
  ["slack-token", `${"xo" + "xb-"}${r(24)}`],
  ["private-key", `-----BEGIN ${"OPENSSH PRIVATE"} KEY-----`],
  ["discord-webhook", `https://discord.com/api/${"web" + "hooks"}/123456789012345678/${r(60)}`],
  ["jwt", `${"ey" + "J"}${r(20)}.${"ey" + "J"}${r(20)}.${r(30)}`],
  ["url-credentials", `postgres://shop:${"S3cr" + "etPass"}@db:5432/shop`],
  ["assignment", `DB_PASSWORD=${"hunter" + "2hunter2"}`],
  ["assignment", `"api_key": "${"q8" + "f7s6d5"}${r(10)}"`],
  ["amazon-order-id", `order ${"112"}-${"4567890"}-${"1234567"} was returned`],
  ["email", `write to ${"jane.doe"}@${"gmail.com"}`],
  ["phone", `call ${"+43"} 660 123 4567`],
  ["cn-mobile", `手机 ${"138"}${"12345678"}`],
];

for (const [rule, text] of SHOULD_CATCH) {
  test(`scanner catches ${rule}: ${text.slice(0, 24)}…`, () => {
    const found = scan(text).map((f) => f.rule);
    assert.ok(found.includes(rule) || (rule === "anthropic-key" && found.includes("sk-key")), `expected ${rule}, got ${found.join(", ") || "nothing"}`);
  });
}

const SHOULD_PASS = [
  "DASHSCOPE_API_KEY lives only in deploy/.env (git-ignored).",
  "Set `DB_PASSWORD=...` and `ADMIN_PASSWORD=<at least 12 characters>` in .env.",
  "token: per-user bearer tokens, stored hashed",
  "secret: ${{ secrets.UNITAS_FEED_WEBHOOK }}",
  "password = $env:ADMIN_PASSWORD",
  "clone git@github.com:your-org/your-team-brain.git",
  "Commit 1e31303 merged PR 1 on 2026-11-15; 75 tests.",
  "The API runs at http://localhost:8080/api/health.",
  "Version 2.1.317, Node 22.18, Spring Boot 4.1.",
  "noreply: 12345+someone@users.noreply.github.com",
];

for (const text of SHOULD_PASS) {
  test(`scanner leaves alone: ${text.slice(0, 40)}`, () => {
    assert.deepEqual(scan(text), []);
  });
}

test("scanner finds nothing in the starter brain (no false positives)", () => {
  for (const rel of walk(join(codeRoot, "brain"))) {
    if (isBinaryLibraryFile(`brain/${rel}`)) continue; // PDFs, Office files and images aren't text
    const findings = scan(read(codeRoot, `brain/${rel}`));
    assert.deepEqual(findings, [], `brain/${rel}: ${JSON.stringify(findings)}`);
  }
});

test("findings are masked", () => {
  const secret = `${"gh" + "p_"}${r(36)}`;
  const [f] = scan(secret);
  assert.ok(!f.excerpt.includes(secret.slice(6)), "excerpt must not contain the secret");
});
