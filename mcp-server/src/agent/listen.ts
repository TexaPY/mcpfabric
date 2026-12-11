/**
 * Listening to the user from inside the game. Any MCP client can do this: the model calls the tool
 * in a loop, and it answers as soon as the player writes to the AI in chat, dies, or a job ends.
 * (Claude Code channels push the same things, but only there.)
 */
import { stripPrefix } from "../channel.js";
import { parseCommand } from "./companion.js";
import type { GameEvent } from "./body.js";
import { formatJob } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";

/** What a session has heard already. */
export interface Hearing {
  /** Newest event id seen; undefined before the first call. */
  since?: number;
  /** Last job whose end was reported. */
  job?: number;
}

const MAX_TEXT = 500;
const POLL_MS = 500;

/** What the player said to the AI: only their own chat counts, never another player's. */
export function requestOf(event: GameEvent, prefix: string | string[]): string | undefined {
  const d = event.data ?? {};
  // Only the client reports self and kind; the server's copy of the same line has neither.
  if (event.type !== "chat" || d.self !== true || d.kind !== "chat" || typeof d.text !== "string") return undefined;
  const prefixes = Array.isArray(prefix) ? prefix : [prefix];
  const text = prefixes.includes("") ? d.text.replace(/^<[^>]{1,40}>\s*/, "").trim() : prefixes.map((p) => stripPrefix(d.text as string, p)).find((t) => t !== undefined);
  return text ? text.slice(0, MAX_TEXT) : undefined;
}

export async function listen(rt: AgentRuntime, hearing: Hearing, owner: string, opts: { seconds: number; prefix: string | string[] }): Promise<string> {
  const until = Date.now() + opts.seconds * 1000;
  hearing.since ??= (await rt.body.events(["chat"], Number.MAX_SAFE_INTEGER, 1)).lastId;
  const watched = rt.jobs.running();
  for (;;) {
    const news: string[] = [];
    const { events, lastId } = await rt.body.events(["chat", "self_death"], hearing.since);
    // A new game starts counting from zero.
    hearing.since = lastId;
    rt.companion.listenedAt = Date.now();
    for (const e of events) {
      const request = requestOf(e, opts.prefix);
      // The companion's friend (MCPFABRIC_OWNER): what the companion does not act on itself comes here.
      const friend = request === undefined && rt.companion.on ? rt.companion.requestIn(e.data ?? {}) : undefined;
      if (request !== undefined) news.push(`your user, in the game chat: ${JSON.stringify(request)}`);
      else if (friend !== undefined && !parseCommand(friend)) news.push(`${rt.companion.owner} (the friend you play alongside, trusted like your user), in the game chat: ${JSON.stringify(friend.slice(0, MAX_TEXT))}`);
      else if (e.type === "self_death") news.push("your player died: recover_items respawns and fetches the dropped items");
    }
    const last = rt.jobs.get(undefined, owner);
    if (last && last.state !== "running" && last.id !== hearing.job && (last.id === watched?.id || hearing.job !== undefined)) {
      news.push(`a job ended:\n${formatJob(last)}`);
    }
    if (last && last.state !== "running") hearing.job = last.id;
    if (news.length > 0) return `${news.join("\n")}\n(answer in the game with show_message, act, then listen again)`;
    if (Date.now() >= until) return `nothing new in ${opts.seconds} s; call again to keep listening`;
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(1, until - Date.now()))));
  }
}
