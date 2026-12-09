import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { findStale, staleFile } from "../src/stale.ts";
import { sh, write } from "./helpers.ts";

const topic = (id: string, covers: string, sha: string, conf = "verified") => `---
id: topic-${id}
title: ${id}
owners: [alice]
covers: [${covers}]
last_verified_commit: "${sha}"
last_verified_at: 2026-11-29
confidence: ${conf}
updated_by: "Alice's Claude"
---
# ${id}

## History
- 2026-11-29 · Alice's Claude · x
`;

test("staleness: flags docs whose covered code changed after they were verified", async () => {
  const root = mkdtempSync(join(tmpdir(), "unitas-stale-"));
  const project = join(root, "project");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", project]);
  sh(project, "config", "user.name", "Dev");
  sh(project, "config", "user.email", "dev@example.com");
  const commit = (rel: string, text: string, msg: string) => {
    write(project, rel, text);
    sh(project, "add", "-A");
    sh(project, "commit", "--quiet", "-m", msg);
    return sh(project, "rev-parse", "--short", "HEAD").trim();
  };
  const c1 = commit("backend/pipeline/Rules.java", "class Rules {}", "Add rules");
  const c2 = commit("docs/notes.md", "notes", "Add notes");
  commit("backend/pipeline/Rules.java", "class Rules { int x; }", "Change a rule");

  const brain = join(root, "brain-repo");
  write(brain, "brain/topics/rules.md", topic("rules", '"backend/pipeline/**"', c1));
  write(brain, "brain/topics/notes.md", topic("notes", '"docs/**"', c2));
  write(brain, "brain/topics/gone.md", topic("gone", '"backend/**"', "deadbee"));
  write(brain, "brain/topics/client.md", topic("client", "", "", "unverified"));

  const report = await findStale(brain, project);
  assert.equal(report.checked, 3, "the unverified doc without covers is skipped");
  const byDoc = Object.fromEntries(report.stale.map((s) => [s.path, s]));
  assert.equal(byDoc["brain/topics/rules.md"]?.commits.length, 1);
  assert.equal(byDoc["brain/topics/rules.md"]?.commits[0].subject, "Change a rule");
  assert.equal(byDoc["brain/topics/notes.md"], undefined, "docs/** didn't change after c2");
  assert.match(byDoc["brain/topics/gone.md"]?.problem ?? "", /isn't in the project history/);

  const text = staleFile(report);
  assert.match(text, /^- topics\/rules\.md: 1 commit\(s\) touched backend\/pipeline\/\*\* since /m);
  assert.match(text, /^- topics\/gone\.md: its last_verified_commit deadbee/m);
});

const decisionDoc = (n: number, covers: string, sha: string) => `---
id: decision-${String(n).padStart(4, "0")}
title: "Decision ${n}"
owners: [alice]
covers: [${covers}]
last_verified_commit: "${sha}"
last_verified_at: 2026-11-29
confidence: verified
updated_by: "Alice's Claude"
status: active
source: "docs/decisions.md#${n}"
---
# ${String(n).padStart(4, "0")} · Decision ${n}

## History
- 2026-11-29 · Alice's Claude · x
`;

test("staleness: a decision watches only its own row of docs/decisions.md", async () => {
  const root = mkdtempSync(join(tmpdir(), "unitas-stale-rows-"));
  const project = join(root, "project");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", project]);
  sh(project, "config", "user.name", "Dev");
  sh(project, "config", "user.email", "dev@example.com");
  const commit = (rel: string, text: string, msg: string) => {
    write(project, rel, text);
    sh(project, "add", "-A");
    sh(project, "commit", "--quiet", "-m", msg);
    return sh(project, "rev-parse", "--short", "HEAD").trim();
  };
  const table = "| # | Decision |\n|---|---|\n| 3 | Pilot ASINs |\n| 4 | Mock mode |\n";
  const base = commit("docs/decisions.md", table, "Decision log");
  commit("docs/decisions.md", table + "| 45 | Remove products |\n", "Add decision 45");
  const brain = join(root, "brain-repo");
  write(brain, "brain/decisions/0003-pilot.md", decisionDoc(3, '"docs/decisions.md"', base));
  write(brain, "brain/decisions/0004-mock.md", decisionDoc(4, '"docs/decisions.md", "backend/Mock.java"', base));

  let report = await findStale(brain, project);
  assert.deepEqual(report.stale, [], "a new row for another decision doesn't make 3 or 4 stale");

  commit("docs/decisions.md", table.replace("| 3 | Pilot ASINs |", "| 3 | Pilot ASINs, now four |") + "| 45 | Remove products |\n", "Change decision 3");
  commit("backend/Mock.java", "class Mock {}", "Change mock mode");
  report = await findStale(brain, project);
  const byDoc = Object.fromEntries(report.stale.map((s) => [s.path, s.commits.map((c) => c.subject)]));
  assert.deepEqual(byDoc["brain/decisions/0003-pilot.md"], ["Change decision 3"]);
  assert.deepEqual(byDoc["brain/decisions/0004-mock.md"], ["Change mock mode"], "its other covered code still counts");
});
