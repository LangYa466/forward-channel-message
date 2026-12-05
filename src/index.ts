// Telegram webhook Worker: forwards channel posts to a target chat (source stays visible).
// - Album items are buffered in a Durable Object (one per media_group_id) and forwarded
//   together once no new item arrived for ALBUM_DEBOUNCE_MS, so they stay ONE album.
// - Bots cannot edit forwarded messages, so an edited post deletes the earlier forward
//   (the whole album, if any) and forwards the current version again.
// - Source -> target message mapping lives in KV.
import { DurableObject } from "cloudflare:workers";

const API = "https://api.telegram.org";
const ALBUM_DEBOUNCE_MS = 1500;

interface Env {
  FORWARDS: KVNamespace;
  ALBUMS: DurableObjectNamespace<AlbumBuffer>;
  BOT_TOKEN: string;
  TARGET_CHAT_ID: string;
  WEBHOOK_SECRET: string;
  SOURCE_CHAT_ID?: string;
}

interface Message {
  message_id: number;
  chat: { id: number };
  media_group_id?: string;
}
interface Update {
  channel_post?: Message;
  edited_channel_post?: Message;
}
// KV `fwd:<chat>:<msg>`: forward of one source message.
interface Forward {
  target: number;
  group?: string;
}
// KV `grp:<chat>:<group>`: [source, target] pairs of a whole album.
type AlbumPairs = [number, number][];

async function tg<T>(env: Env, method: string, params: Record<string, unknown>): Promise<T> {
  for (;;) {
    const resp = await fetch(`${API}/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = await resp.json<{
      ok: boolean;
      result?: T;
      description?: string;
      parameters?: { retry_after?: number };
    }>();
    if (data.ok) return data.result as T;
    const retryAfter = data.parameters?.retry_after;
    if (retryAfter === undefined) throw new Error(`${method}: ${data.description}`);
    await scheduler.wait((retryAfter + 1) * 1000);
  }
}

// `ids` must be ascending; forwardMessages keeps that order and album grouping.
async function forward(env: Env, chatId: number, ids: number[], group?: string): Promise<void> {
  const res = await tg<{ message_id: number }[]>(env, "forwardMessages", {
    chat_id: env.TARGET_CHAT_ID,
    from_chat_id: chatId,
    message_ids: ids,
  });
  if (res.length !== ids.length) {
    // Telegram skips messages it cannot forward; positional mapping would be wrong.
    console.error(`forwardMessages returned ${res.length}/${ids.length}; mapping not stored`);
    return;
  }
  const writes = ids.map((id, i) =>
    env.FORWARDS.put(`fwd:${chatId}:${id}`, JSON.stringify({ target: res[i].message_id, group } satisfies Forward)),
  );
  if (group) {
    const pairs: AlbumPairs = ids.map((id, i) => [id, res[i].message_id]);
    writes.push(env.FORWARDS.put(`grp:${chatId}:${group}`, JSON.stringify(pairs)));
  }
  await Promise.all(writes);
}

async function reforward(env: Env, post: Message): Promise<void> {
  const chatId = post.chat.id;
  const own = await env.FORWARDS.get<Forward>(`fwd:${chatId}:${post.message_id}`, "json");
  if (!own) {
    console.warn(`edit for unknown message ${chatId}/${post.message_id}; skipped`);
    return;
  }
  const pairs: AlbumPairs = (own.group &&
    (await env.FORWARDS.get<AlbumPairs>(`grp:${chatId}:${own.group}`, "json"))) || [[post.message_id, own.target]];
  try {
    await tg(env, "deleteMessages", { chat_id: env.TARGET_CHAT_ID, message_ids: pairs.map((p) => p[1]) });
  } catch (err) {
    // already deleted by hand, or older than 48h: still forward the new version
    console.warn("deleting old forward failed:", err);
  }
  await forward(env, chatId, pairs.map((p) => p[0]), own.group);
}

export class AlbumBuffer extends DurableObject<Env> {
  async add(chatId: number, group: string, messageId: number): Promise<void> {
    const storage = this.ctx.storage;
    if (await storage.get<boolean>("done")) return; // Telegram redelivered after flush
    const ids = (await storage.get<number[]>("ids")) ?? [];
    if (!ids.includes(messageId)) ids.push(messageId);
    await storage.put({ ids, chatId, group });
    await storage.setAlarm(Date.now() + ALBUM_DEBOUNCE_MS);
  }

  async alarm(): Promise<void> {
    const stored = await this.ctx.storage.get<number | string | number[]>(["ids", "chatId", "group"]);
    const ids = stored.get("ids") as number[] | undefined;
    if (!ids) return;
    await forward(this.env, stored.get("chatId") as number, ids.sort((a, b) => a - b), stored.get("group") as string);
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put("done", true);
  }
}

export default {
  async fetch(req, env): Promise<Response> {
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
    const update = await req.json<Update>();
    const post = update.channel_post;
    const edited = update.edited_channel_post;
    const msg = post ?? edited;
    if (!msg || (env.SOURCE_CHAT_ID && String(msg.chat.id) !== env.SOURCE_CHAT_ID)) {
      return new Response("ignored");
    }
    // Always 200 on failure: a Telegram retry would re-send whatever already went through.
    try {
      if (edited) await reforward(env, edited);
      else if (msg.media_group_id) {
        const key = `${msg.chat.id}:${msg.media_group_id}`;
        await env.ALBUMS.get(env.ALBUMS.idFromName(key)).add(msg.chat.id, msg.media_group_id, msg.message_id);
      } else if (!(await env.FORWARDS.get(`fwd:${msg.chat.id}:${msg.message_id}`))) {
        await forward(env, msg.chat.id, [msg.message_id]);
      }
    } catch (err) {
      console.error("update failed:", err);
    }
    return new Response("ok");
  },
} satisfies ExportedHandler<Env>;
