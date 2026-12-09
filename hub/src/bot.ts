// Unitas Discord bot. Start: `cd hub; node src/bot.ts` (or `node src/bot.ts --check` to test the setup).
//
// - @mention it, reply to it, or DM it: Claude Code answers from the brain and the code (read-only).
// - In the shared channels (default #unitas) it reads the last messages of the channel with every question, so
//   everyone shares one conversation and it can refer to what others said. Elsewhere and in DMs it remembers
//   the conversation for 30 minutes per channel and person, privately.
// - /ask, /search, /status, /team, /review, /prs, /reset as slash commands in the team server.
// - Only the team (Discord names in brain/people/*.md, plus UNITAS_BOT_ALLOW) may ask.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBotConfig, ConfigError, type BotConfig } from "./config.ts";
import { Mirror } from "./mirror.ts";
import { ClaudeAsker, spawnRunner, type AskResult } from "./claude.ts";
import { Reviewer, parseReviewRequest, parseListRequest, asksAboutPrs, type RepoKey } from "./review.ts";
import { git } from "../../tools/src/git.ts";
import { Rest, Gateway, INTENTS, DiscordError } from "./discord.ts";
import { allowList, chunk, stripMention, formatHistory, looksLikeNoContentIntent, type Asker, type DiscordMessage } from "./text.ts";
import { loadPeople, statusTable } from "../../tools/src/brain.ts";
import { search, formatHits } from "../../tools/src/search.ts";
import { teamReport } from "../../tools/src/brief.ts";

export const COMMANDS = [
  { name: "ask", description: "Ask Claude: the brain, the project code, or anything else", options: [{ type: 3, name: "question", description: "Your question", required: true }] },
  { name: "search", description: "Search the brain for words (fast, no AI)", options: [{ type: 3, name: "query", description: "Words to look for", required: true }] },
  { name: "status", description: "Who is working on what (from the people pages)" },
  { name: "team", description: "What everyone's Claude did lately", options: [{ type: 4, name: "days", description: "How many days back (default 7)", required: false, min_value: 1, max_value: 60 }] },
  {
    name: "review",
    description: "Have Unitas review a pull request for you, like /unitas:review (approves only if every check passes)",
    options: [
      { type: 4, name: "pr", description: "Pull request number", required: true, min_value: 1 },
      { type: 3, name: "repo", description: "Which repo (default: the one where this number is open)", required: false, choices: [{ name: "brain (unitas)", value: "brain" }, { name: "project", value: "project" }] },
    ],
  },
  { name: "prs", description: "Open pull requests in the brain and the project, and who still has to review them (live from GitHub)" },
  { name: "reset", description: "Forget our conversation and start fresh" },
];

const HELP = [
  "Hi, I'm **Unitas**. I know the team brain and the project code, and I can help with general questions too. For example:",
  "• `@Unitas what are the open questions?` (brain)",
  "• `@Unitas how does the login work?` (code)",
  "• `@Unitas explain database migrations simply` (general)",
  "In #unitas I read the last messages of the channel, so we can all talk to me together. In other channels and DMs I only see what you send me.",
  "I can also review a pull request for you: `/review 37` (I take the repo where #37 is open; add repo brain or project if both have one), or `@Unitas review project 17`. I approve only if every check passes; your own brain PRs too, but not your own project PRs.",
  "`/prs` (or `@Unitas open prs`) lists the open pull requests of both repos and who still has to review them, live from GitHub.",
  "Slash commands: `/ask`, `/search`, `/status`, `/team`, `/review`, `/prs`, `/reset`. Apart from reviews I only read; I can't change anything.",
].join("\n");

const NO_REVIEWS = "Reviews aren't set up on this PC yet (I have no GitHub token). The admin can add one: see hub/README.md.";

const log = (s: string) => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  process.stdout.write(`${stamp}  ${s}\n`); // local time, like the rest of Unitas
};

export interface Deps {
  cfg: BotConfig;
  rest: Pick<Rest, "send" | "typing" | "defer" | "reply" | "editOriginal" | "followup" | "messages">;
  asker: Pick<ClaudeAsker, "ask" | "reset">;
  /** /review and /prs; missing when no GitHub token is set. */
  reviewer?: { review(key: RepoKey | null, number: number, asker: Asker): Promise<string>; listOpen(): Promise<string> };
  brainDir: string;
  /** Shared channels: channel ID → name. */
  shared?: Map<string, string>;
}

/** Everything the bot does with Discord events. Separate from main() so tests can drive it. */
export class Bot {
  botId = "";
  private d: Deps;
  private resetAfter = new Map<string, string>(); // shared channel → ignore messages up to this ID
  private warnedNoContent = false;
  constructor(d: Deps) {
    this.d = d;
  }

  private nameOf = (username: string | undefined, fallback: string): string =>
    (username && this.who(username)?.name) || fallback;

  /** For a shared channel: its name and a loader for its recent messages (before the given message). */
  private channel(channelId: string, before?: string) {
    const name = this.d.shared?.get(channelId);
    if (!name) return undefined;
    return {
      name,
      history: async () => {
        const msgs = (await this.d.rest.messages(channelId, this.d.cfg.historyLimit ?? 40, before)) as DiscordMessage[];
        if (!this.warnedNoContent && looksLikeNoContentIntent(msgs, this.botId)) {
          this.warnedNoContent = true;
          log(`#${name}: other people's messages arrive empty. Turn on Bot > Message Content Intent in the developer portal.`);
        }
        return formatHistory(msgs, this.botId, this.nameOf, { after: this.resetAfter.get(channelId) });
      },
    };
  }

  /** The teammate with this Discord user name (people pages, `discord:`), if there is one. */
  private who(username: string | undefined): Asker | undefined {
    if (!username) return undefined;
    return allowList(loadPeople(this.d.brainDir), this.d.cfg.extraAllow).get(username.toLowerCase());
  }

  /** Whoever writes. The server is the team's own, so everyone in it may ask; the people pages only give names. */
  private askerOf(user: { username?: string; global_name?: string | null } | undefined): Asker {
    return this.who(user?.username) ?? { brainId: "", name: user?.global_name || user?.username || "someone" };
  }

  private label(a: Asker) {
    return a.brainId ? `${a.name} (brain ID ${a.brainId})` : a.name;
  }

  /**
   * A question about PRs or reviews gets the live list of open PRs from GitHub with it. Without it Unitas only has
   * the brain's notes, which may say "merged" for an older PR with the same number, or be out of date.
   */
  private async withLivePrs(question: string): Promise<string> {
    if (!this.d.reviewer || !asksAboutPrs(question)) return question;
    let live: string;
    try {
      live = await this.d.reviewer.listOpen();
    } catch {
      return question;
    }
    return [
      "Live from GitHub, read just now (this is the truth for which PRs are open and how far their reviews are; a PR missing from it is closed or merged, and this list doesn't say which; the brain and journals may be out of date, and brain PR #n and project PR #n are different PRs):",
      "<<<",
      live,
      ">>>",
      "",
      question,
    ].join("\n");
  }

  async onEvent(type: string, data: any): Promise<void> {
    if (type === "READY") {
      this.botId = data.user?.id ?? "";
      log(`online as ${data.user?.username ?? "?"}`);
    } else if (type === "MESSAGE_CREATE") await this.onMessage(data);
    else if (type === "INTERACTION_CREATE") await this.onInteraction(data);
  }

  async onMessage(m: any): Promise<void> {
    if (!this.botId || m.author?.bot || m.author?.id === this.botId) return;
    const dm = !m.guild_id;
    if (!dm && m.guild_id !== this.d.cfg.guildId) return;
    const mentioned = (m.mentions ?? []).some((u: any) => u.id === this.botId);
    const replyToBot = m.referenced_message?.author?.id === this.botId;
    if (!dm && !mentioned && !replyToBot) return;

    const send = async (text: string) => {
      for (const [i, part] of chunk(text).entries()) await this.d.rest.send(m.channel_id, part, i === 0 ? m.id : undefined);
    };
    const asker = this.askerOf(m.author);
    const question = stripMention(String(m.content ?? ""), this.botId);
    if (!question || /^(help|hi|hello|hey)\W*$/i.test(question)) return send(HELP);
    const shared = dm ? undefined : this.channel(m.channel_id, m.id);
    if (/^(reset|new chat|forget)\W*$/i.test(question)) {
      if (shared) {
        this.resetAfter.set(m.channel_id, m.id);
        return send(`OK, fresh start: I'll ignore everything in #${shared.name} before this message.`);
      }
      this.d.asker.reset(`${m.channel_id}:${m.author.id}`);
      return send("OK, fresh start.");
    }

    if (parseListRequest(question)) {
      if (!this.d.reviewer) return send(NO_REVIEWS);
      log(`open PRs for ${asker.name}`);
      return send(await this.d.reviewer.listOpen());
    }

    const wanted = parseReviewRequest(question);
    if (wanted) {
      if (!this.d.reviewer) return send(NO_REVIEWS);
      log(`review request from ${asker.name}: ${wanted.key ?? "either repo"} #${wanted.number}`);
      await send(`On it: looking at ${wanted.key ? `${wanted.key} PR` : "PR"} #${wanted.number} for ${asker.name}. A review takes a few minutes.`);
      const keepTyping = setInterval(() => void this.d.rest.typing(m.channel_id).catch(() => {}), 8000);
      try {
        return await send(await this.d.reviewer.review(wanted.key, wanted.number, asker));
      } finally {
        clearInterval(keepTyping);
      }
    }

    log(`ask from ${asker.name} (${question.length} chars, ${dm ? "DM" : shared ? `#${shared.name}, shared` : "server"})`);
    const typing = setInterval(() => void this.d.rest.typing(m.channel_id).catch(() => {}), 8000);
    void this.d.rest.typing(m.channel_id).catch(() => {});
    let result: AskResult;
    try {
      result = await this.d.asker.ask(`${m.channel_id}:${m.author.id}`, asker.brainId || asker.name, this.label(asker), await this.withLivePrs(question), shared);
    } finally {
      clearInterval(typing);
    }
    await send(result.ok ? result.text : `⚠ ${result.text}`);
  }

  async onInteraction(i: any): Promise<void> {
    if (i.type !== 2) return; // application commands only
    const r = this.d.rest;
    const user = i.member?.user ?? i.user;
    const name = String(i.data?.name ?? "");
    const opt = (k: string) => (i.data?.options ?? []).find((o: any) => o.name === k)?.value;
    if (i.guild_id && i.guild_id !== this.d.cfg.guildId) return;

    const asker = this.askerOf(user);
    const channelId = String(i.channel_id ?? i.channel?.id ?? "");
    const conversation = `${channelId}:${user.id}`;
    const shared = i.guild_id ? this.channel(channelId) : undefined;

    if (name === "reset") {
      if (shared) {
        this.resetAfter.set(channelId, String(i.id));
        await r.reply(i.id, i.token, `OK, fresh start: I'll ignore everything in #${shared.name} before now.`);
        return;
      }
      this.d.asker.reset(conversation);
      await r.reply(i.id, i.token, "OK, fresh start.", true);
      return;
    }

    await r.defer(i.id, i.token);
    let text: string;
    try {
      if (name === "ask") {
        const q = String(opt("question") ?? "").trim();
        log(`/ask from ${asker.name} (${q.length} chars)`);
        const res = await this.d.asker.ask(conversation, asker.brainId || asker.name, this.label(asker), await this.withLivePrs(q), shared);
        text = `> ${q.slice(0, 300)}\n\n${res.ok ? res.text : `⚠ ${res.text}`}`;
      } else if (name === "review") {
        const n = Number(opt("pr"));
        const repo = opt("repo");
        const key: RepoKey | null = repo === "project" || repo === "brain" ? repo : null;
        log(`/review from ${asker.name}: ${key ?? "either repo"} #${n}`);
        text = this.d.reviewer ? await this.d.reviewer.review(key, n, asker) : NO_REVIEWS;
      } else if (name === "prs") {
        log(`/prs from ${asker.name}`);
        text = this.d.reviewer ? await this.d.reviewer.listOpen() : NO_REVIEWS;
      } else if (name === "search") {
        const q = String(opt("query") ?? "");
        text = `**Search:** ${q}\n${formatHits(search(this.d.brainDir, q, { limit: 6 }))}`;
      } else if (name === "status") {
        text = statusTable(loadPeople(this.d.brainDir));
      } else if (name === "team") {
        text = teamReport(this.d.brainDir, Number(opt("days") ?? 7));
      } else text = HELP;
    } catch (e) {
      log(`/${name} failed: ${e instanceof Error ? e.message : e}`);
      text = "⚠ Something went wrong on my side. Try again, or ask whoever runs the bot to look at its window.";
    }
    const parts = chunk(text);
    await r.editOriginal(this.d.cfg.appId, i.token, parts[0]);
    for (const part of parts.slice(1)) await r.followup(this.d.cfg.appId, i.token, part);
  }
}

async function main(): Promise<number> {
  let cfg: BotConfig;
  try {
    cfg = loadBotConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`Unitas bot: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  const check = process.argv.includes("--check");

  const mirror = new Mirror(cfg.home, "brain", cfg.brainRepoUrl);
  await mirror.ensure();
  log(`brain clone: ${mirror.dir}`);
  let code: Mirror | null = null;
  if (cfg.projectRepoUrl) {
    code = new Mirror(cfg.home, "project", cfg.projectRepoUrl, { branch: cfg.projectBranch });
    try {
      await code.ensure();
      log(`project code clone (read-only): ${code.dir}`);
    } catch (e) {
      log(`no project code: ${e instanceof Error ? e.message : e}. Answering from the brain only.`);
      code = null;
    }
  }
  const team = [...allowList(loadPeople(mirror.dir), cfg.extraAllow).values()].map((a) => a.name);
  log(`teammates known from the people pages: ${team.join(", ")}`);

  const rest = new Rest(cfg.token);
  const me = await rest.call<{ username: string }>("GET", "/users/@me");
  log(`token OK: ${me.username}`);
  try {
    await rest.registerCommands(cfg.appId, cfg.guildId, COMMANDS);
  } catch (e) {
    if (e instanceof DiscordError && e.status === 403) {
      throw new Error(
        `the bot isn't on server ${cfg.guildId} yet (or was invited without slash commands). Invite it with:\n` +
          `  https://discord.com/oauth2/authorize?client_id=${cfg.appId}&scope=bot+applications.commands&permissions=274877975552`,
      );
    }
    throw e;
  }
  log(`slash commands registered in server ${cfg.guildId}`);

  // Shared channels: names or IDs from UNITAS_BOT_CHANNELS, looked up in the server.
  const shared = new Map<string, string>();
  if (cfg.sharedChannels.length) {
    const channels = await rest.guildChannels(cfg.guildId).catch(() => []);
    for (const want of cfg.sharedChannels) {
      const ch = channels.find((c) => c.id === want || c.name.toLowerCase() === want);
      if (ch) shared.set(ch.id, ch.name);
      else log(`shared channel "${want}" not found on the server; create it or fix UNITAS_BOT_CHANNELS`);
    }
    if (shared.size) log(`shared channels (bot reads the last ${cfg.historyLimit} messages): ${[...shared.values()].map((n) => `#${n}`).join(", ")}`);
  }

  const asker = new ClaudeAsker({
    cwd: mirror.dir,
    claudePath: cfg.claudePath,
    model: cfg.model || undefined,
    codeDir: code?.dir,
    perHour: cfg.perHour,
    timeoutMs: cfg.timeoutMs,
    beforeAsk: async () => {
      await mirror.refresh();
      await code?.refresh();
    },
  });

  if (check) {
    log("asking Claude Code a test question…");
    const r = await asker.ask("check", "check", "the setup check", "In one sentence: what is this project?");
    log(r.ok ? `Claude Code OK: ${r.text.slice(0, 200)}` : `Claude Code problem: ${r.text}`);
    return r.ok ? 0 : 1;
  }

  let reviewer: Reviewer | undefined;
  if (cfg.githubToken) {
    reviewer = new Reviewer({
      token: cfg.githubToken,
      repos: cfg.repos,
      dirs: { brain: mirror.dir, project: code?.dir },
      refresh: async () => {
        await mirror.refresh(0);
        await code?.refresh(0);
      },
      home: cfg.home,
      claudePath: cfg.claudePath,
      model: cfg.model || undefined,
      timeoutMs: cfg.reviewTimeoutMs,
      perHour: cfg.reviewsPerHour,
      people: () => loadPeople(mirror.dir),
      exclusive: (fn) => asker.exclusive(fn),
      run: spawnRunner,
      git,
      log,
    });
    log(`reviews on: /review (${cfg.reviewsPerHour} per person per hour)`);
  } else log("reviews off: set UNITAS_BOT_GITHUB_TOKEN in hub/.env to turn on /review");

  const bot = new Bot({ cfg, rest, asker, brainDir: mirror.dir, shared, reviewer });
  const gateway = new Gateway(cfg.token, INTENTS, (t, d) => void bot.onEvent(t, d).catch((e) => log(`error: ${e instanceof Error ? e.message : e}`)), {
    log,
    onFatal: () => process.exit(1),
  });
  gateway.start();
  const stop = () => {
    log("stopping");
    gateway.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return new Promise<number>(() => {}); // runs until stopped
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`Unitas bot: ${e instanceof Error ? e.message : e}\n`);
      process.exit(1);
    },
  );
}
