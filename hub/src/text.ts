// Small text helpers for Discord: mentions, message limits, who may ask.
import type { Person } from "../../tools/src/brain.ts";

export const DISCORD_MAX = 2000;

/** Removes mentions of the bot (<@id> and the old <@!id> form) and trims. */
export function stripMention(content: string, botId: string): string {
  return content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
}

/**
 * Splits text into Discord-sized messages, at line breaks where possible. A code block cut in two is
 * closed at the end of one part and opened again in the next, so formatting doesn't run on.
 */
export function chunk(text: string, max = 1900): string[] {
  const limit = max - 8; // room for the closing fence
  const lines: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    for (let i = 0; i < line.length || i === 0; i += limit - 10) lines.push(line.slice(i, i + limit - 10)); // hard cut of very long lines
  }
  const parts: string[] = [];
  let cur = "";
  let fence = false; // is a code block open at the end of cur?
  for (const line of lines) {
    const next = cur ? `${cur}\n${line}` : line;
    if (next.length > limit && cur.trim()) {
      parts.push(fence ? `${cur}\n\`\`\`` : cur);
      cur = fence ? `\`\`\`\n${line}` : line;
    } else cur = next;
    if (/^\s*```/.test(line)) fence = !fence;
  }
  if (cur.trim()) parts.push(cur);
  return parts.length ? parts : ["(empty answer)"];
}

export interface DiscordMessage {
  id: string;
  content?: string;
  timestamp?: string;
  author?: { id: string; username?: string; global_name?: string | null; bot?: boolean };
  mentions?: { id: string; username?: string; global_name?: string | null }[];
  attachments?: unknown[];
  embeds?: unknown[];
}

/** Snowflake IDs grow with time; compares them without losing precision. */
export function isAfter(id: string, than: string | undefined): boolean {
  if (!than) return true;
  try {
    return BigInt(id) > BigInt(than);
  } catch {
    return true;
  }
}

/**
 * Turns Discord's message list (newest first, as the API returns it) into a compact transcript, oldest first:
 * "[14:05] Dave: text". The bot's own messages are "you", cut shorter. Mentions become @names. The oldest lines
 * are dropped first when the whole thing gets too long.
 */
export function formatHistory(
  messages: DiscordMessage[],
  botId: string,
  nameOf: (username: string | undefined, fallback: string) => string,
  opts: { maxChars?: number; after?: string } = {},
): string {
  const lines: string[] = [];
  for (const m of [...messages].reverse()) {
    if (!isAfter(m.id, opts.after)) continue;
    const mine = m.author?.id === botId;
    let text = String(m.content ?? "");
    for (const u of m.mentions ?? []) {
      const label = u.id === botId ? "you" : nameOf(u.username, u.global_name || u.username || "someone");
      text = text.replace(new RegExp(`<@!?${u.id}>`, "g"), `@${label}`);
    }
    text = text.replace(/\s+/g, " ").trim();
    const extras = (m.attachments?.length ? ` [${m.attachments.length} attachment(s)]` : "") + (!text && m.embeds?.length ? " [embed]" : "");
    if (!text && !extras) continue;
    const cap = mine ? 600 : 800;
    if (text.length > cap) text = `${text.slice(0, cap)}…`;
    const who = mine ? "you" : nameOf(m.author?.username, m.author?.global_name || m.author?.username || "someone");
    const time = m.timestamp ? new Date(m.timestamp) : null;
    const hhmm = time && !isNaN(time.getTime()) ? `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")} ` : "";
    lines.push(`[${hhmm.trim()}] ${who}: ${text}${extras}`.replace(/^\[\] /, ""));
  }
  const max = opts.maxChars ?? 10_000;
  while (lines.length > 1 && lines.join("\n").length > max) lines.shift();
  return lines.join("\n");
}

/** True when messages from others arrive without text: the bot lacks the Message Content intent. */
export function looksLikeNoContentIntent(messages: DiscordMessage[], botId: string): boolean {
  const others = messages.filter((m) => m.author?.id !== botId && !m.author?.bot && !(m.mentions ?? []).some((u) => u.id === botId));
  if (others.length < 2) return false;
  return others.every((m) => !String(m.content ?? "").trim() && !m.attachments?.length && !m.embeds?.length);
}

export interface Asker {
  brainId: string;
  name: string;
}

/** Discord user names (lower-case) of the team, from the people pages, plus any extra names from the config. */
export function allowList(people: Person[], extra: string[] = []): Map<string, Asker> {
  const map = new Map<string, Asker>();
  for (const p of people) if (p.discord) map.set(p.discord.trim().toLowerCase(), { brainId: p.id, name: p.name });
  for (const name of extra) if (!map.has(name)) map.set(name, { brainId: "", name });
  return map;
}
