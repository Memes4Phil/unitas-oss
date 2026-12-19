// Fake secrets are built from pieces at run time, so no scanner (ours or gitleaks) sees a real-looking one in the source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "../src/scan.ts";
import { walk, read } from "../src/brain.ts";
import { codeRoot } from "../src/config.ts";
import { isBinaryLibraryFile } from "../src/validate.ts";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { writeSampleBrain } from "./helpers.ts";

const r = (n: number, chars = "aB3dE5gH7j") => Array.from({ length: n }, (_, i) => chars[i % chars.length]).join("");

const SHOULD_CATCH: [string, string][] = [
  ["github-token", `token ${"gh" + "p_"}${r(36)}`],
  ["github-token", `${"github" + "_pat_"}${r(60)}`],
  ["anthropic-key", `CLAUDE_CODE_OAUTH_TOKEN is ${"sk-" + "ant-oat01-"}${r(40)}`],
  ["sk-key", `API key ${"s" + "k-"}${r(32)}`],
  ["aws-key", `${"AK" + "IA"}${"ABCDEFGHIJ234567"}`],
  ["google-key", `${"AI" + "za"}${r(35)}`],
  ["slack-token", `${"xo" + "xb-"}${r(24)}`],
  ["private-key", `-----BEGIN ${"OPENSSH PRIVATE"} KEY-----`],
  ["discord-webhook", `https://discord.com/api/${"web" + "hooks"}/123456789012345678/${r(60)}`],
  ["jwt", `${"ey" + "J"}${r(20)}.${"ey" + "J"}${r(20)}.${r(30)}`],
  ["url-credentials", `postgres://shop:${"S3cr" + "etPass"}@db:5432/shop`],
  ["assignment", `DB_PASSWORD=${"hunter" + "2hunter2"}`],
  ["assignment", `"api_key": "${"q8" + "f7s6d5"}${r(10)}"`],
  ["stripe-key", `- stripe ${"sk" + "_live_"}51H${r(27)}`],
  ["stripe-key", `STRIPE_KEY is ${"sk" + "_test_"}${r(24)}`],
  ["stripe-key", `restricted key ${"rk" + "_live_"}${r(24)}`],
  ["stripe-key", `${"rk" + "_test_"}${r(99)}`],
  ["stripe-webhook-secret", `webhook signing: ${"wh" + "sec_"}${r(32)}`],
  ["gitlab-token", `git clone https://gitlab.example.com/x.git with ${"gl" + "pat-"}${r(20)}`],
  ["npm-token", `//registry.npmjs.org/:_authToken=${"np" + "m_"}${r(36)}`],
  ["huggingface-token", `huggingface-cli login --token ${"h" + "f_"}${r(34)}`],
  ["sendgrid-key", `mail key ${"S" + "G."}${r(22)}.${r(43)}`],
  ["bearer-token", `curl -H "Authorization: ${"Bea" + "rer"} ${r(40)}" https://api.example.com`],
  ["bearer-token", `authorization: ${"bea" + "rer"} ${"3f2b8c1e-9d4a"}-${"4c7b-8e2f-1a2b3c4d5e6f"}`],
  ["env-secret", `${"PG" + "PASSWORD"}=${"hunter" + "2hunter2"} psql -h db shop`],
  ["env-secret", `export ${"AUTH" + "TOKEN"}="${r(24)}"`],
  ["env-secret", `${"MYSQL_ROOT" + "PASSWD"}: '${"S3cr" + "etPass99"}'`],
  ["env-secret", `${"APP" + "SECRET"} = ${"q8" + "f7s6d5"}${r(10)}`],
  ["env-secret", `      ${"PG" + "PASSWORD"}: "${"S3cr" + "etPass99"}"   # docker-compose.yml`],
  // A key without a single digit is still a key when it mixes upper and lower case.
  ["gitlab-token", `${"gl" + "pat-"}${r(20, "aBcDeFgHiJkLm")}`],
  ["stripe-webhook-secret", `${"wh" + "sec_"}${r(32, "QwErTyUiOpAsDf")}`],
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
  // Long numbers are IDs far more often than card numbers: there is no card, IBAN or SSN rule.
  "Stripe's test card 4242424242424242 always succeeds in test mode.",
  "The Discord channel is 123456789012345678, the server 138123456789012345.",
  // How docs show the shape of a key, and prose that only names the formats.
  "sk_test_xxx",
  `Docs write ${"sk" + "_test_"}${"x".repeat(24)} or ${"sk" + "_live_"}${"X".repeat(24)} where the key goes.`,
  "Stripe keys start with sk_live_ or sk_test_ (restricted ones with rk_live_); webhook secrets start with whsec_.",
  `Publishable keys are meant to be public: ${"pk" + "_live_"}${r(24)}`,
  "GitLab tokens (glpat-...) and npm tokens (npm_...) live in the vault; hf_hub_download needs HF_TOKEN.",
  // "The key goes here", written as words after the real prefix.
  `export GITLAB_PAT=${"gl" + "pat-"}your-personal-access-token`,
  `STRIPE_KEY=${"sk" + "_live_"}YOURSECRETKEYGOESHERE`,
  `${"np" + "m_"}${"replacewithyourtoken".repeat(2)} and ${"h" + "f_"}${"yourhuggingfacetokengoeshere".repeat(2)}`,
  `${"S" + "G."}your_sendgrid_api_key_here.and_the_second_part_of_the_sendgrid_key_goes_here`,
  "npm_config_registry and npm_package_version are set by npm itself.",
  "The SendGrid key (SG.xxx.yyy) is in the vault; SG. is its prefix.",
  "Bearer <token>",
  "Bearer token",
  "Send the header `Authorization: Bearer $API_TOKEN`; bearer tokens expire after an hour.",
  "headers: { authorization: `Bearer ${env.GITHUB_TOKEN}` }",
  "Bearer process.env.API_TOKEN_V2",
  "Bearer YOUR_ACCESS_TOKEN_GOES_HERE",
  "PASSWORD=<your password>",
  "PGPASSWORD=<your password>",
  "TOKEN=${{ secrets.X }}",
  "NPM_AUTHTOKEN=${{ secrets.NPM_TOKEN }}",
  "PGPASSWORD=$DB_PASS and DB_SECRET=changeme in the example file.",
  "PGPASSWORD comes from the vault; PGPASSWORD_FILE=/run/secrets/pg_password1 only points at it.",
  "AUTHTOKEN=$(vault read -field=token secret/app1)",
  "MAXTOKEN=4096 and CONTEXT_TOKEN: 128000 are model limits, not secrets.",
  // Code that reads the secret from the environment names it, it doesn't hold it. (In pieces, like the
  // fake secrets: a name with a digit after "=" is what other scanners take for a key.)
  `const PGPASSWORD = ${"process." + "env"}.PGPASSWORD_V2;`,
  `AUTH_TOKEN = ${"os." + "environ"}["AUTH_TOKEN_V2"]`,
  `token: ${"import.meta." + "env"}.VITE_API_TOKEN_V2`,
  // Ordinary prose that mentions the words.
  "The bearer of the token must present it; passwords and secrets never go into the brain.",
  "Bearer authentication is described in RFC 6750, section 2.1.",
  "Rotate the STRIPE_WEBHOOK_SECRET every 90 days: the new one is in the vault under stripe/webhook2.",
  "RESET_PASSWORD_TOKEN_TTL=3600seconds",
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

test("scanner finds nothing in the sample brain the other tests are built on", () => {
  const dir = mkdtempSync(join(tmpdir(), "unitas-scan-"));
  try {
    writeSampleBrain(dir);
    const files = walk(join(dir, "brain"));
    assert.ok(files.length > 5, "the sample brain was written");
    for (const rel of files) assert.deepEqual(scan(read(dir, `brain/${rel}`)), [], `brain/${rel}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findings are masked", () => {
  const secret = `${"gh" + "p_"}${r(36)}`;
  const [f] = scan(secret);
  assert.ok(!f.excerpt.includes(secret.slice(6)), "excerpt must not contain the secret");
  for (const text of [`${"sk" + "_live_"}${r(30)}`, `${"PG" + "PASSWORD"}=${"hunter" + "2hunter2"}`, `${"Bea" + "rer"} ${r(40)}`]) {
    const [found] = scan(text);
    assert.ok(found && !found.excerpt.includes(text.slice(8)), `excerpt must not contain the secret: ${found?.excerpt}`);
  }
});

test("one secret is reported once, by the rule that names it best", () => {
  // An environment variable the older "assignment" rule already knows keeps that finding and gets no second one.
  assert.deepEqual(scan(`DB_SECRET=${"q8f7" + "s6d5x1"}`).map((f) => f.rule), ["assignment"]);
  assert.deepEqual(scan(`DB_PASSWORD=${"hunter" + "2hunter2"}`).map((f) => f.rule), ["assignment"]);
  // "Bearer" in front of a token another rule knows by its prefix adds nothing.
  assert.deepEqual(scan(`Authorization: ${"Bea" + "rer"} ${"gh" + "p_"}${r(36)}`).map((f) => f.rule), ["github-token"]);
  assert.deepEqual(scan(`Authorization: ${"Bea" + "rer"} ${"sk" + "_live_"}${r(30)}`).map((f) => f.rule), ["stripe-key"]);
  // Two different secrets on one line are both reported.
  assert.deepEqual(scan(`${"Bea" + "rer"} ${r(40)} for jane.doe@${"gmail.com"}`).map((f) => f.rule).sort(), ["bearer-token", "email"]);
});
