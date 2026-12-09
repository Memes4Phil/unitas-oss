// A minimal Discord client: REST over fetch and the gateway over the WebSocket built into Node.
// No discord.js: the bot needs only messages, typing and slash commands, and this keeps the hub
// free of dependencies (anyone who can push here can change code that runs on a teammate's PC).
const API = "https://discord.com/api/v10";
const GATEWAY = "wss://gateway.discord.gg/?v=10&encoding=json";
const USER_AGENT = "DiscordBot (https://github.com, 0.1)";

// GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES. No MESSAGE_CONTENT: Discord still sends the text of
// messages that mention the bot and of DMs, which is all the bot reads.
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 12);

type FetchFn = typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NO_PINGS = { parse: [] as string[] }; // answers never ping @everyone, roles or users

export class DiscordError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Rest {
  private token: string;
  private fetchFn: FetchFn;
  constructor(token: string, fetchFn: FetchFn = fetch) {
    this.token = token;
    this.fetchFn = fetchFn;
  }

  async call<T = unknown>(method: string, path: string, body?: unknown, auth = true): Promise<T> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await this.fetchFn(`${API}${path}`, {
        method,
        headers: {
          "User-Agent": USER_AGENT,
          ...(auth ? { Authorization: `Bot ${this.token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429) {
        const info = (await res.json().catch(() => ({}))) as { retry_after?: number };
        await sleep(Math.min(10, info.retry_after ?? 1) * 1000 + 100);
        continue;
      }
      if (!res.ok) {
        const info = (await res.json().catch(() => ({}))) as { message?: string; code?: number };
        // Never echo the request: it could contain the token in a header on some proxies' error pages.
        throw new DiscordError(res.status, `Discord ${method} ${path.replace(/\/[\w-]{60,}/g, "/…")} answered ${res.status}${info.message ? `: ${info.message}` : ""}`);
      }
      return (res.status === 204 ? undefined : await res.json()) as T;
    }
    throw new DiscordError(429, `Discord ${method} ${path}: still rate-limited after retries`);
  }

  send(channelId: string, content: string, replyTo?: string) {
    return this.call("POST", `/channels/${channelId}/messages`, {
      content,
      allowed_mentions: NO_PINGS,
      ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
    });
  }

  /** Recent messages of a channel, newest first (Discord's order). Needs Read Message History. */
  messages(channelId: string, limit: number, before?: string) {
    const q = `limit=${Math.max(1, Math.min(100, limit))}${before && /^\d+$/.test(before) ? `&before=${before}` : ""}`;
    return this.call<any[]>("GET", `/channels/${channelId}/messages?${q}`);
  }

  guildChannels(guildId: string) {
    return this.call<{ id: string; name: string; type: number }[]>("GET", `/guilds/${guildId}/channels`);
  }

  typing(channelId: string) {
    return this.call("POST", `/channels/${channelId}/typing`);
  }

  registerCommands(appId: string, guildId: string, commands: unknown[]) {
    return this.call("PUT", `/applications/${appId}/guilds/${guildId}/commands`, commands);
  }

  /** "The bot is thinking…": must happen within 3 seconds of the interaction. */
  defer(interactionId: string, token: string, ephemeral = false) {
    return this.call("POST", `/interactions/${interactionId}/${token}/callback`, { type: 5, data: ephemeral ? { flags: 64 } : {} }, false);
  }

  reply(interactionId: string, token: string, content: string, ephemeral = false) {
    return this.call("POST", `/interactions/${interactionId}/${token}/callback`, { type: 4, data: { content, allowed_mentions: NO_PINGS, ...(ephemeral ? { flags: 64 } : {}) } }, false);
  }

  editOriginal(appId: string, token: string, content: string) {
    return this.call("PATCH", `/webhooks/${appId}/${token}/messages/@original`, { content, allowed_mentions: NO_PINGS }, false);
  }

  followup(appId: string, token: string, content: string, ephemeral = false) {
    return this.call("POST", `/webhooks/${appId}/${token}`, { content, allowed_mentions: NO_PINGS, ...(ephemeral ? { flags: 64 } : {}) }, false);
  }
}

export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface GatewayOptions {
  connect?: (url: string) => SocketLike;
  log?: (s: string) => void;
  random?: () => number;
  onFatal?: (reason: string) => void;
}

// Close codes after which reconnecting can't help (bad token, bad intents, …).
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export class Gateway {
  private ws: SocketLike | null = null;
  private seq: number | null = null;
  private sessionId: string | null = null;
  private resumeUrl: string | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private firstBeat: ReturnType<typeof setTimeout> | null = null;
  private acked = true;
  private stopped = false;
  private failures = 0;
  private connectFn: (url: string) => SocketLike;
  private log: (s: string) => void;
  private random: () => number;

  private token: string;
  private intents: number;
  private onDispatch: (type: string, data: any) => void;
  private opts: GatewayOptions;

  constructor(token: string, intents: number, onDispatch: (type: string, data: any) => void, opts: GatewayOptions = {}) {
    this.token = token;
    this.intents = intents;
    this.onDispatch = onDispatch;
    this.opts = opts;
    this.connectFn = opts.connect ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.log = opts.log ?? (() => {});
    this.random = opts.random ?? Math.random;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    this.ws?.close(1000);
  }

  private open() {
    const resuming = Boolean(this.sessionId && this.resumeUrl);
    const url = resuming ? `${this.resumeUrl}/?v=10&encoding=json` : GATEWAY;
    const ws = this.connectFn(url);
    this.ws = ws;
    ws.onmessage = (ev) => this.onMessage(ws, String(ev.data), resuming);
    ws.onclose = (ev) => this.onClose(ws, ev.code);
    ws.onerror = () => {}; // a close event follows
  }

  private sendJson(ws: SocketLike, payload: unknown) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      /* the close handler reconnects */
    }
  }

  private onMessage(ws: SocketLike, raw: string, resuming: boolean) {
    if (ws !== this.ws) return;
    let p: { op: number; d: any; s?: number | null; t?: string | null };
    try {
      p = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof p.s === "number") this.seq = p.s;
    switch (p.op) {
      case 10: {
        // Hello: start the heartbeat, then identify or resume.
        const interval = Number(p.d?.heartbeat_interval) || 41_250;
        this.clearTimers();
        this.acked = true;
        const beat = () => {
          if (!this.acked) {
            this.log("gateway: no heartbeat ack, reconnecting");
            ws.close(4000);
            return;
          }
          this.acked = false;
          this.sendJson(ws, { op: 1, d: this.seq });
        };
        this.firstBeat = setTimeout(() => {
          beat();
          this.heartbeat = setInterval(beat, interval);
        }, Math.floor(interval * this.random()));
        if (resuming) this.sendJson(ws, { op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
        else this.sendJson(ws, { op: 2, d: { token: this.token, intents: this.intents, properties: { os: process.platform, browser: "unitas", device: "unitas" } } });
        break;
      }
      case 11:
        this.acked = true;
        break;
      case 1:
        this.sendJson(ws, { op: 1, d: this.seq });
        break;
      case 7: // Discord asks us to reconnect and resume
        ws.close(4000);
        break;
      case 9: // invalid session; d says whether it can be resumed
        if (!p.d) {
          this.sessionId = null;
          this.resumeUrl = null;
          this.seq = null;
        }
        ws.close(4000);
        break;
      case 0:
        if (p.t === "READY") {
          this.sessionId = p.d?.session_id ?? null;
          this.resumeUrl = p.d?.resume_gateway_url ?? null;
          this.failures = 0;
        }
        if (p.t === "RESUMED") this.failures = 0;
        if (p.t) {
          try {
            this.onDispatch(p.t, p.d);
          } catch (e) {
            this.log(`handler error for ${p.t}: ${e instanceof Error ? e.message : e}`);
          }
        }
        break;
    }
  }

  private onClose(ws: SocketLike, code: number) {
    if (ws !== this.ws) return;
    this.clearTimers();
    this.ws = null;
    if (this.stopped) return;
    if (FATAL.has(code)) {
      const reason = code === 4004 ? "the bot token is wrong (4004)" : code === 4014 ? "intents not allowed (4014)" : `Discord closed with ${code}`;
      this.stopped = true;
      this.log(`gateway: ${reason}`);
      this.opts.onFatal?.(reason);
      return;
    }
    if (code === 4007 || code === 4009) {
      this.sessionId = null;
      this.resumeUrl = null;
      this.seq = null;
    }
    this.failures++;
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(this.failures - 1, 5)) + Math.floor(this.random() * 1000);
    this.log(`gateway: closed (${code}), reconnecting in ${Math.round(wait / 1000)} s`);
    setTimeout(() => {
      if (!this.stopped) this.open();
    }, wait);
  }

  private clearTimers() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.firstBeat) clearTimeout(this.firstBeat);
    this.heartbeat = null;
    this.firstBeat = null;
  }
}
