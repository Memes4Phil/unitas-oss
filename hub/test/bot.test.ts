import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chunk, stripMention, allowList, formatHistory, looksLikeNoContentIntent, isAfter, type DiscordMessage } from "../src/text.ts";
import { parseEnvFile, hubRoot, repoRoot } from "../src/config.ts";
import { claudeArgs, parseResult, systemPrompt, projectInfo, ClaudeAsker, type Runner } from "../src/claude.ts";
import { Mirror } from "../src/mirror.ts";
import { Gateway, Rest, type SocketLike } from "../src/discord.ts";
import { Bot, COMMANDS } from "../src/bot.ts";

// The template's unitas.config.json as it ships, kept as a fixture next to the tools tests. The file in
// the repository root names a team's own repos as soon as they run init, and these tests must pass there too.
const TEMPLATE = join(repoRoot, "tools", "test", "fixtures");

/**
 * loadBotConfig reads the unitas.config.json two folders above its own file and can't be pointed
 * elsewhere. So the test loads a copy of that file from a temp folder that has the template's config
 * above it.
 */
async function configOverTemplate(dir: string): Promise<typeof import("../src/config.ts")> {
  mkdirSync(join(dir, "hub", "src"), { recursive: true });
  writeFileSync(join(dir, "hub", "package.json"), '{ "type": "module" }\n');
  copyFileSync(join(hubRoot, "src", "config.ts"), join(dir, "hub", "src", "config.ts"));
  copyFileSync(join(TEMPLATE, "unitas.config.json"), join(dir, "unitas.config.json"));
  return (await import(pathToFileURL(join(dir, "hub", "src", "config.ts")).href)) as typeof import("../src/config.ts");
}

// ---------- text ----------

test("chunk keeps short text whole and splits long text under the Discord limit", () => {
  assert.deepEqual(chunk("hello"), ["hello"]);
  const long = Array.from({ length: 300 }, (_, i) => `line ${i} with some words`).join("\n");
  const parts = chunk(long);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 2000, `part has ${p.length} chars`);
  assert.equal(parts.join("\n"), long);
});

test("chunk closes and reopens a code block that is cut", () => {
  const code = ["```", ...Array.from({ length: 200 }, (_, i) => `const x${i} = ${i}; // padding padding`), "```"].join("\n");
  const parts = chunk(code, 1000);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.equal((p.match(/```/g) ?? []).length % 2, 0, "every part has balanced fences");
});

test("chunk hard-cuts a single line that is too long", () => {
  const parts = chunk("x".repeat(5000));
  assert.ok(parts.length >= 3);
  for (const p of parts) assert.ok(p.length <= 2000);
});

test("stripMention removes both mention forms", () => {
  assert.equal(stripMention("<@123> what is K2?", "123"), "what is K2?");
  assert.equal(stripMention("hey <@!123>", "123"), "hey");
});

test("formatHistory: oldest first, long lines cut, oldest dropped when too long, empty skipped", () => {
  const msgs: DiscordMessage[] = [
    { id: "3", content: "x".repeat(2000), author: { id: "u1", username: "a" } },
    { id: "2", content: "", author: { id: "u2", username: "b" } },
    { id: "1", content: "first", author: { id: "u3", username: "c" }, attachments: [{}] },
  ];
  const text = formatHistory(msgs, "BOT", (_u, f) => f);
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "c: first [1 attachment(s)]");
  assert.ok(lines[1].length < 820);
  assert.equal(formatHistory(msgs, "BOT", (_u, f) => f, { maxChars: 100 }).split("\n").length, 1, "drops the oldest first");
  assert.equal(formatHistory(msgs, "BOT", (_u, f) => f, { after: "2" }).split("\n").length, 1);
});

test("isAfter compares Discord IDs as big numbers", () => {
  assert.ok(isAfter("1000000000000000002", "1000000000000000001"));
  assert.ok(!isAfter("1000000000000000001", "1000000000000000001"));
  assert.ok(isAfter("5", undefined));
});

test("looksLikeNoContentIntent spots empty texts from others", () => {
  const empty = [1, 2, 3].map((i) => ({ id: String(i), content: "", author: { id: `u${i}` } }));
  assert.ok(looksLikeNoContentIntent(empty, "BOT"));
  assert.ok(!looksLikeNoContentIntent([...empty, { id: "9", content: "hi", author: { id: "u9" } }], "BOT"));
});

test("allowList maps Discord names from people pages to brain IDs, case-insensitive", () => {
  const people = [{ id: "dave", name: "Dave", discord: "Dave_DC" }] as never;
  const map = allowList(people, ["guest"]);
  assert.deepEqual(map.get("dave_dc"), { brainId: "dave", name: "Dave" });
  assert.deepEqual(map.get("guest"), { brainId: "", name: "guest" });
  assert.equal(map.get("stranger"), undefined);
});

// ---------- config ----------

test("parseEnvFile handles comments, quotes and empty values", () => {
  const env = parseEnvFile('A=1\n# c\nB = "two # not a comment"\nC=            # Bot > Reset Token\nD=x # note\r\n');
  assert.deepEqual(env, { A: "1", B: "two # not a comment", C: "", D: "x" });
});

test("loadBotConfig says what is missing and checks IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unitas-bot-"));
  try {
    const { loadBotConfig, ConfigError } = await configOverTemplate(dir);
    assert.throws(() => loadBotConfig({}, join(dir, "none.env")), (e: Error) => e instanceof ConfigError && /DISCORD_TOKEN/.test(e.message));
    writeFileSync(join(dir, ".env"), "DISCORD_TOKEN=t\nDISCORD_APP_ID=abc\nDISCORD_GUILD_ID=123456\n");
    assert.throws(() => loadBotConfig({}, join(dir, ".env")), /DISCORD_APP_ID must be a Discord ID/);
    const cfg = loadBotConfig({ DISCORD_APP_ID: "123456", LOCALAPPDATA: dir }, join(dir, ".env"));
    assert.equal(cfg.token, "t");
    assert.equal(cfg.brainRepoUrl, "https://github.com/your-org/your-team-brain.git");
    assert.equal(cfg.home, join(dir, "unitas-bot"));
    assert.equal(cfg.projectRepoUrl, "https://github.com/your-org/your-project.git");
    assert.equal(cfg.projectBranch, "main");
    assert.deepEqual(cfg.sharedChannels, ["unitas"], "#unitas by default");
    assert.equal(cfg.historyLimit, 40);
    assert.deepEqual(loadBotConfig({ DISCORD_APP_ID: "123456", UNITAS_BOT_CHANNELS: "#Unitas, 999" }, join(dir, ".env")).sharedChannels, ["unitas", "999"]);
    assert.deepEqual(loadBotConfig({ DISCORD_APP_ID: "123456", UNITAS_BOT_CHANNELS: "none" }, join(dir, ".env")).sharedChannels, []);
    assert.equal(loadBotConfig({ DISCORD_APP_ID: "123456", UNITAS_BOT_CODE: "0" }, join(dir, ".env")).projectRepoUrl, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Claude Code ----------

test("claudeArgs runs Claude Code restricted and read-only, with the question never on the command line", () => {
  const args = claudeArgs({});
  for (const flag of ["-p", "--safe-mode", "--restricted", "--strict-mcp-config"]) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
  assert.ok(!args.includes("bypassPermissions"));
  assert.throws(() => claudeArgs({ resume: "not-a-uuid; rm -rf" }));
  assert.throws(() => claudeArgs({ model: "sonnet --dangerously" }));
  assert.ok(claudeArgs({ resume: "0f8fad5b-d9cb-469f-a165-70867728950e" }).includes("--resume"));
});

test("the project code is added read-only, and the prompt explains the three sources", () => {
  const args = claudeArgs({ codeDir: "C:\\bot\\project" });
  assert.equal(args[args.indexOf("--add-dir") + 1], "C:\\bot\\project");
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.throws(() => claudeArgs({ codeDir: "C:\\x\"\n--dangerously" }));
  const project = projectInfo(TEMPLATE);
  assert.deepEqual(project, { name: "Example Project", repo: "your-org/your-project" });
  const withCode = systemPrompt("C:\\bot\\project", project);
  assert.match(withCode, /your-org\/your-project at C:\\bot\\project/);
  assert.match(withCode, /General knowledge, not from the brain/);
  assert.match(withCode, /General knowledge never fills a gap about the project/);
  assert.match(systemPrompt(undefined, project), /project code isn't available/);
  assert.ok(!claudeArgs({}).includes("--add-dir"));
});

test("Mirror clones once, then refreshes at most once a minute and keeps the old copy when offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unitas-mirror-"));
  try {
    const calls: string[] = [];
    let now = 0;
    let online = true;
    const git = async (_cwd: string, args: string[]) => {
      calls.push(args[0]);
      if (args[0] === "clone") mkdirSync(join(dir, "project", ".git"), { recursive: true });
      return { ok: online, code: online ? 0 : 1, stdout: "", stderr: online ? "" : "offline", timedOut: false };
    };
    const m = new Mirror(dir, "project", "https://github.com/x/y.git", { branch: "main", git, now: () => now });
    await m.ensure();
    assert.deepEqual(calls, ["clone"]);
    await m.refresh();
    assert.deepEqual(calls, ["clone"], "no pull within a minute");
    now = 61_000;
    await m.refresh();
    assert.deepEqual(calls, ["clone", "fetch", "reset", "clean"], "removed files go too");
    now = 200_000;
    online = false;
    await m.refresh();
    assert.deepEqual(calls.slice(4), ["fetch"], "no reset after a failed fetch");
    assert.throws(() => new Mirror(dir, "../evil", "u"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Mirror retries a failed reset (Windows file locks) and then cleans", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unitas-mirror-"));
  try {
    mkdirSync(join(dir, "brain", ".git"), { recursive: true });
    const calls: string[] = [];
    let resets = 0;
    const git = async (_cwd: string, args: string[]) => {
      calls.push(args[0]);
      const ok = args[0] !== "reset" || ++resets > 1;
      return { ok, code: ok ? 0 : 128, stdout: "", stderr: ok ? "" : "unable to create file: File exists", timedOut: false };
    };
    const waits: number[] = [];
    const m = new Mirror(dir, "brain", "https://github.com/x/y.git", { git, now: () => 120_000, sleep: async (ms) => void waits.push(ms) });
    await m.refresh();
    assert.deepEqual(calls, ["fetch", "reset", "reset", "clean"]);
    assert.deepEqual(waits, [1500], "it waits before trying again");
    assert.throws(() => new Mirror(dir, "../evil", "u"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ClaudeAsker passes the code folder to Claude Code", async () => {
  const { run, calls } = fakeRunner(["ok"]);
  const asker = new ClaudeAsker({ cwd: "/brain", claudePath: "claude", codeDir: "/project", perHour: 5, timeoutMs: 1000, run });
  await asker.ask("c", "dave", "Dave", "how does SessionGuard work?");
  assert.equal(calls[0].args[calls[0].args.indexOf("--add-dir") + 1], "/project");
});

test("parseResult reads the JSON result and reports errors", () => {
  const ok = parseResult(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: " Hi ", session_id: "0f8fad5b-d9cb-469f-a165-70867728950e" }));
  assert.deepEqual(ok, { ok: true, text: "Hi", sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e" });
  assert.equal(parseResult("not json").ok, false);
  const err = parseResult(JSON.stringify({ is_error: true, subtype: "error_max_turns", result: "" }));
  assert.equal(err.ok, false);
  assert.match(err.text, /error_max_turns/);
});

function fakeRunner(answers: string[]) {
  const calls: { args: string[]; input: string; cwd: string }[] = [];
  const run: Runner = async (_cmd, args, input, cwd) => {
    calls.push({ args, input, cwd });
    const n = calls.length;
    return { code: 0, stdout: JSON.stringify({ result: answers[n - 1] ?? "answer", session_id: `0f8fad5b-d9cb-469f-a165-7086772895${String(n).padStart(2, "0")}` }), stderr: "", timedOut: false };
  };
  return { run, calls };
}

test("ClaudeAsker passes the question on stdin, continues a conversation and resets it", async () => {
  const { run, calls } = fakeRunner(["one", "two", "three"]);
  const asker = new ClaudeAsker({ cwd: "/brain", claudePath: "claude", perHour: 10, timeoutMs: 1000, run });
  assert.equal((await asker.ask("c1", "dave", "Dave (brain ID dave)", "what is K2?")).text, "one");
  assert.match(calls[0].input, /Question from Dave \(brain ID dave\) in Discord:\n\nwhat is K2\?/);
  assert.equal(calls[0].cwd, "/brain");
  assert.ok(!calls[0].args.includes("--resume"));
  await asker.ask("c1", "dave", "Dave", "and K3?");
  assert.equal(calls[1].args[calls[1].args.indexOf("--resume") + 1], "0f8fad5b-d9cb-469f-a165-708677289501");
  asker.reset("c1");
  await asker.ask("c1", "dave", "Dave", "new topic");
  assert.ok(!calls[2].args.includes("--resume"));
});

test("ClaudeAsker answers one question at a time and enforces the hourly limit", async () => {
  let running = 0;
  let maxRunning = 0;
  const run: Runner = async () => {
    running++;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    return { code: 0, stdout: JSON.stringify({ result: "ok" }), stderr: "", timedOut: false };
  };
  const asker = new ClaudeAsker({ cwd: ".", claudePath: "claude", perHour: 2, timeoutMs: 1000, run });
  const results = await Promise.all([asker.ask("a", "dave", "Dave", "1"), asker.ask("b", "dave", "Dave", "2"), asker.ask("c", "dave", "Dave", "3")]);
  assert.equal(maxRunning, 1);
  assert.deepEqual(results.map((r) => r.ok), [true, true, false]);
  assert.match(results[2].text, /2 questions in the last hour/);
});

test("ClaudeAsker explains a timeout and a missing Claude Code", async () => {
  const slow = new ClaudeAsker({ cwd: ".", claudePath: "claude", perHour: 5, timeoutMs: 1, run: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) });
  assert.match((await slow.ask("a", "x", "X", "q")).text, /too long/);
  const missing = new ClaudeAsker({ cwd: ".", claudePath: "claude", perHour: 5, timeoutMs: 1, run: async () => ({ code: null, stdout: "", stderr: "spawn claude ENOENT", timedOut: false }) });
  assert.match((await missing.ask("a", "x", "X", "q")).text, /isn't installed/);
});

// ---------- gateway ----------

class FakeSocket implements SocketLike {
  sent: any[] = [];
  closed: number | null = null;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    this.closed = code;
    this.onclose?.({ code });
  }
  receive(p: unknown) {
    this.onmessage?.({ data: JSON.stringify(p) });
  }
}

test("gateway identifies, dispatches events, and resumes after a reconnect request", async () => {
  const sockets: FakeSocket[] = [];
  const events: string[] = [];
  const gw = new Gateway("TOKEN", 4609, (t) => events.push(t), { connect: (u) => (sockets.push(new FakeSocket(u)), sockets.at(-1)!), random: () => 0 });
  gw.start();
  const a = sockets[0];
  assert.match(a.url, /gateway\.discord\.gg/);
  a.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
  assert.equal(a.sent[0].op, 2);
  assert.equal(a.sent[0].d.token, "TOKEN");
  assert.equal(a.sent[0].d.intents, 4609);
  a.receive({ op: 0, s: 1, t: "READY", d: { session_id: "sess", resume_gateway_url: "wss://resume.example", user: { id: "9" } } });
  a.receive({ op: 0, s: 2, t: "MESSAGE_CREATE", d: {} });
  assert.deepEqual(events, ["READY", "MESSAGE_CREATE"]);

  a.receive({ op: 7, d: null }); // reconnect request
  await new Promise((r) => setTimeout(r, 1100)); // first backoff is 1 s (random 0)
  const b = sockets[1];
  assert.match(b.url, /^wss:\/\/resume\.example/);
  b.receive({ op: 10, d: { heartbeat_interval: 60_000 } });
  assert.deepEqual(b.sent.find((p) => p.op === 6)?.d, { token: "TOKEN", session_id: "sess", seq: 2 });
  gw.stop();
});

test("gateway stops for good on a bad token", () => {
  let fatal = "";
  const sockets: FakeSocket[] = [];
  const gw = new Gateway("BAD", 1, () => {}, { connect: (u) => (sockets.push(new FakeSocket(u)), sockets.at(-1)!), onFatal: (r) => (fatal = r) });
  gw.start();
  sockets[0].onclose?.({ code: 4004 });
  assert.match(fatal, /token is wrong/);
  assert.equal(sockets.length, 1);
});

test("Rest retries after a 429 and never pings anyone", async () => {
  const calls: any[] = [];
  let n = 0;
  const fetchFn = (async (url: string, init: any) => {
    calls.push({ url, init });
    n++;
    if (n === 1) return new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 });
    return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
  }) as unknown as typeof fetch;
  const rest = new Rest("TOKEN", fetchFn);
  await rest.send("c1", "hello @everyone", "m0");
  assert.equal(calls.length, 2);
  const body = JSON.parse(calls[1].init.body);
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.equal(body.message_reference.message_id, "m0");
  assert.equal(calls[1].init.headers.Authorization, "Bot TOKEN");
});

// ---------- the bot's event handling ----------

function brainWithPeople(): string {
  const root = mkdtempSync(join(tmpdir(), "unitas-brain-"));
  mkdirSync(join(root, "brain", "people"), { recursive: true });
  writeFileSync(join(root, "brain", "people", "dave.md"), "---\nid: dave\nname: Dave\ndiscord: dave_dc\narea: comms\nupdated: 2026-11-27\n---\n# Dave\n");
  writeFileSync(join(root, "brain", "CORE.md"), "# Core\n\nThe K2 KPI is search-term coverage.\n");
  return root;
}

function fakeDeps(root: string, history: DiscordMessage[] = []) {
  const sent: { channel: string; text: string; replyTo?: string }[] = [];
  const asked: string[] = [];
  const contexts: { channel?: string; history?: string }[] = [];
  const fetched: { channel: string; before?: string }[] = [];
  const interactions: { kind: string; text?: string }[] = [];
  const rest = {
    send: async (channel: string, text: string, replyTo?: string) => void sent.push({ channel, text, replyTo }),
    typing: async () => undefined,
    defer: async () => void interactions.push({ kind: "defer" }),
    reply: async (_i: string, _t: string, text: string) => void interactions.push({ kind: "reply", text }),
    editOriginal: async (_a: string, _t: string, text: string) => void interactions.push({ kind: "edit", text }),
    followup: async (_a: string, _t: string, text: string) => void interactions.push({ kind: "followup", text }),
    messages: async (channel: string, _limit: number, before?: string) => (fetched.push({ channel, before }), history),
  };
  const asker = {
    ask: async (_c: string, _p: string, who: string, q: string, channel?: { name: string; history: () => Promise<string> }) => {
      asked.push(`${who}: ${q}`);
      contexts.push(channel ? { channel: channel.name, history: await channel.history() } : {});
      return { ok: true, text: "From brain/CORE.md: K2 is search-term coverage." };
    },
    reset: () => true,
  };
  const cfg = { guildId: "G1", appId: "A1", extraAllow: [], historyLimit: 40 } as never;
  const shared = new Map([["CHAT", "unitas"]]);
  return { bot: new Bot({ cfg, rest: rest as never, asker: asker as never, brainDir: root, shared }), sent, asked, interactions, contexts, fetched };
}

test("in #unitas the bot reads the channel and everyone shares it; elsewhere it doesn't", async () => {
  const root = brainWithPeople();
  try {
    const history: DiscordMessage[] = [
      { id: "103", content: "<@BOT> what's K2?", timestamp: "2026-12-03T14:02:00Z", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }] },
      { id: "102", content: "I think the payments branch passes now", timestamp: "2026-12-03T14:01:00Z", author: { id: "u9", username: "bob_dc", global_name: "Bob" } },
      { id: "101", content: "K2 is search-term coverage.", timestamp: "2026-12-03T14:00:00Z", author: { id: "BOT", username: "Unitas", bot: true } },
    ];
    const { bot, contexts, fetched } = fakeDeps(root, history);
    await bot.onEvent("READY", { user: { id: "BOT" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "104", channel_id: "CHAT", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> what did Bob say?" });
    assert.deepEqual(fetched, [{ channel: "CHAT", before: "104" }]);
    assert.equal(contexts[0].channel, "unitas");
    const lines = contexts[0].history!.split("\n");
    assert.match(lines[0], /\] you: K2 is search-term coverage\./);
    assert.match(lines[1], /\] Bob: I think the payments branch passes now/);
    assert.match(lines[2], /\] Dave: @you what's K2\?/, "team names come from the people pages");

    await bot.onEvent("MESSAGE_CREATE", { id: "105", channel_id: "OTHER", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> hi there, question" });
    assert.deepEqual(contexts[1], {}, "other channels stay private, no history read");
    assert.equal(fetched.length, 1);
    await bot.onEvent("MESSAGE_CREATE", { id: "106", channel_id: "DM", author: { id: "u1", username: "dave_dc" }, content: "private question" });
    assert.deepEqual(contexts[2], {}, "DMs stay private");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reset in #unitas hides everything before it", async () => {
  const root = brainWithPeople();
  try {
    const history: DiscordMessage[] = [
      { id: "300", content: "new stuff after the reset", author: { id: "u1", username: "dave_dc" } },
      { id: "200", content: "@Unitas reset", author: { id: "u1", username: "dave_dc" } },
      { id: "100", content: "old stuff", author: { id: "u1", username: "dave_dc" } },
    ];
    const { bot, sent, contexts } = fakeDeps(root, history);
    await bot.onEvent("READY", { user: { id: "BOT" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "200", channel_id: "CHAT", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> reset" });
    assert.match(sent[0].text, /ignore everything in #unitas before this message/);
    await bot.onEvent("MESSAGE_CREATE", { id: "301", channel_id: "CHAT", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> go" });
    assert.match(contexts[0].history!, /new stuff after the reset/);
    assert.doesNotMatch(contexts[0].history!, /old stuff/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bot answers a team member's mention, with the mention removed", async () => {
  const root = brainWithPeople();
  try {
    const { bot, sent, asked } = fakeDeps(root);
    await bot.onEvent("READY", { user: { id: "BOT", username: "Unitas" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "m1", channel_id: "c1", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> what is K2?" });
    assert.deepEqual(asked, ["Dave (brain ID dave): what is K2?"]);
    assert.equal(sent[0].replyTo, "m1");
    assert.match(sent[0].text, /search-term coverage/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bot ignores messages that don't mention it, other servers and bots; answers anyone in the team server", async () => {
  const root = brainWithPeople();
  try {
    const { bot, sent, asked } = fakeDeps(root);
    await bot.onEvent("READY", { user: { id: "BOT" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "1", channel_id: "c", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [], content: "talking to people" });
    await bot.onEvent("MESSAGE_CREATE", { id: "2", channel_id: "c", guild_id: "OTHER", author: { id: "u1", username: "dave_dc" }, mentions: [{ id: "BOT" }], content: "<@BOT> hi" });
    await bot.onEvent("MESSAGE_CREATE", { id: "3", channel_id: "c", guild_id: "G1", author: { id: "b", username: "otherbot", bot: true }, mentions: [{ id: "BOT" }], content: "<@BOT> q" });
    assert.equal(sent.length, 0);
    await bot.onEvent("MESSAGE_CREATE", { id: "4", channel_id: "c", guild_id: "G1", author: { id: "s", username: "newname", global_name: "Bob" }, mentions: [{ id: "BOT" }], content: "<@BOT> what is K2?" });
    assert.deepEqual(asked, ["Bob: what is K2?"], "no people page needed; the display name is used");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bot answers DMs and replies to its own messages without a mention", async () => {
  const root = brainWithPeople();
  try {
    const { bot, asked } = fakeDeps(root);
    await bot.onEvent("READY", { user: { id: "BOT" } });
    await bot.onEvent("MESSAGE_CREATE", { id: "1", channel_id: "dm", author: { id: "u1", username: "dave_dc" }, content: "what is K2?" });
    await bot.onEvent("MESSAGE_CREATE", { id: "2", channel_id: "c", guild_id: "G1", author: { id: "u1", username: "dave_dc" }, mentions: [], referenced_message: { author: { id: "BOT" } }, content: "and K3?" });
    assert.equal(asked.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("slash commands: /search works without AI, /ask goes through Claude", async () => {
  const root = brainWithPeople();
  try {
    const { bot, interactions, asked } = fakeDeps(root);
    const base = { type: 2, id: "i1", token: "tok", guild_id: "G1", channel_id: "c1", member: { user: { id: "u1", username: "dave_dc" } } };
    await bot.onEvent("INTERACTION_CREATE", { ...base, data: { name: "search", options: [{ name: "query", value: "K2 coverage" }] } });
    assert.deepEqual(interactions.map((x) => x.kind), ["defer", "edit"]);
    assert.match(interactions[1].text!, /brain\/CORE\.md/);
    await bot.onEvent("INTERACTION_CREATE", { ...base, data: { name: "ask", options: [{ name: "question", value: "what is K2?" }] } });
    assert.equal(asked.length, 1);
    assert.match(interactions.at(-1)!.text!, /> what is K2\?/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("slash command list is valid for Discord (names lower-case, descriptions short)", () => {
  for (const c of COMMANDS) {
    assert.match(c.name, /^[a-z]{1,32}$/);
    assert.ok(c.description.length <= 100, c.name);
  }
});
