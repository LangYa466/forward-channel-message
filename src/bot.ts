// Long-polling Telegram bot: copies channel posts to a target chat.
// - Albums (media_group_id) are buffered and sent as ONE album via copyMessages.
// - Edits of a channel post edit the previously copied message (mapping in SQLite).
// Runs on Node >= 22.18 (native TS type stripping + node:sqlite), no dependencies.
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.telegram.org";
const ALBUM_DEBOUNCE_MS = 1500;
const POLL_TIMEOUT_S = 50;
const RETRY_DELAY_MS = 5000;

interface MessageEntity {
  type: string;
  offset: number;
  length: number;
  [key: string]: unknown;
}
interface FileRef {
  file_id: string;
  file_unique_id: string;
}
interface Message {
  message_id: number;
  chat: { id: number };
  media_group_id?: string;
  text?: string;
  entities?: MessageEntity[];
  caption?: string;
  caption_entities?: MessageEntity[];
  photo?: FileRef[];
  video?: FileRef;
  animation?: FileRef;
  audio?: FileRef;
  document?: FileRef;
}
interface Update {
  update_id: number;
  channel_post?: Message;
  edited_channel_post?: Message;
}
interface Media {
  type: "photo" | "video" | "animation" | "audio" | "document";
  file_id: string;
  file_unique_id: string;
}

class TgError extends Error {
  code: number;
  retryAfter: number | undefined;
  constructor(message: string, code: number, retryAfter?: number) {
    super(message);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing env var ${name}`);
    process.exit(1);
  }
  return v;
}

try {
  process.loadEnvFile();
} catch {
  // no .env file: rely on the real environment (systemd EnvironmentFile)
}

const BOT_TOKEN = need("BOT_TOKEN");
const TARGET_CHAT_ID = need("TARGET_CHAT_ID");
const SOURCE_CHAT_ID = process.env.SOURCE_CHAT_ID;
const DB_PATH = process.env.DB_PATH ?? "data/messages.db";

const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS message_map (
    source_chat_id    INTEGER NOT NULL,
    source_message_id INTEGER NOT NULL,
    target_chat_id    TEXT    NOT NULL,
    target_message_id INTEGER NOT NULL,
    file_unique_id    TEXT,
    PRIMARY KEY (source_chat_id, source_message_id)
  )
`);
const getMapping = db.prepare(
  "SELECT target_chat_id, target_message_id, file_unique_id FROM message_map WHERE source_chat_id = ? AND source_message_id = ?",
);
const putMapping = db.prepare(
  "INSERT OR REPLACE INTO message_map (source_chat_id, source_message_id, target_chat_id, target_message_id, file_unique_id) VALUES (?, ?, ?, ?, ?)",
);
const setFileId = db.prepare(
  "UPDATE message_map SET file_unique_id = ? WHERE source_chat_id = ? AND source_message_id = ?",
);

async function tg<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  for (;;) {
    const resp = await fetch(`${API}/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = (await resp.json()) as {
      ok: boolean;
      result?: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    if (data.ok) return data.result as T;
    const retryAfter = data.parameters?.retry_after;
    if (data.error_code === 429 && retryAfter !== undefined) {
      await sleep((retryAfter + 1) * 1000);
      continue;
    }
    throw new TgError(data.description ?? "unknown error", data.error_code ?? 0, retryAfter);
  }
}

function extractMedia(m: Message): Media | undefined {
  if (m.photo?.length) {
    const p = m.photo[m.photo.length - 1];
    return { type: "photo", file_id: p.file_id, file_unique_id: p.file_unique_id };
  }
  // animation before document: animations also carry a `document` field
  for (const type of ["video", "animation", "audio", "document"] as const) {
    const f = m[type];
    if (f) return { type, file_id: f.file_id, file_unique_id: f.file_unique_id };
  }
  return undefined;
}

function remember(post: Message, targetMessageId: number): void {
  putMapping.run(
    post.chat.id,
    post.message_id,
    TARGET_CHAT_ID,
    targetMessageId,
    extractMedia(post)?.file_unique_id ?? null,
  );
}

async function sendSingle(post: Message): Promise<void> {
  if (getMapping.get(post.chat.id, post.message_id)) return; // redelivered update
  const res = await tg<{ message_id: number }>("copyMessage", {
    chat_id: TARGET_CHAT_ID,
    from_chat_id: post.chat.id,
    message_id: post.message_id,
  });
  remember(post, res.message_id);
}

async function sendAlbum(posts: Message[]): Promise<void> {
  const fresh = posts
    .filter((p) => !getMapping.get(p.chat.id, p.message_id))
    .sort((a, b) => a.message_id - b.message_id);
  if (fresh.length === 0) return;
  const res = await tg<{ message_id: number }[]>("copyMessages", {
    chat_id: TARGET_CHAT_ID,
    from_chat_id: fresh[0].chat.id,
    message_ids: fresh.map((p) => p.message_id),
  });
  if (res.length !== fresh.length) {
    // Telegram skips uncopyable messages; positional mapping would be wrong.
    console.error(`copyMessages returned ${res.length}/${fresh.length} messages; edit mapping not stored`);
    return;
  }
  fresh.forEach((p, i) => remember(p, res[i].message_id));
}

async function applyEdit(post: Message): Promise<void> {
  const row = getMapping.get(post.chat.id, post.message_id) as
    | { target_chat_id: string; target_message_id: number; file_unique_id: string | null }
    | undefined;
  if (!row) {
    console.warn(`edit for unknown message ${post.chat.id}/${post.message_id}; skipped (not forwarded by this bot)`);
    return;
  }
  const target = { chat_id: row.target_chat_id, message_id: row.target_message_id };
  try {
    if (post.text !== undefined) {
      await tg("editMessageText", { ...target, text: post.text, entities: post.entities ?? [] });
      return;
    }
    const media = extractMedia(post);
    if (!media) return; // poll/sticker/etc: nothing editable
    const caption = { caption: post.caption ?? "", caption_entities: post.caption_entities ?? [] };
    if (media.file_unique_id !== row.file_unique_id) {
      await tg("editMessageMedia", {
        ...target,
        media: { type: media.type, media: media.file_id, ...caption },
      });
      setFileId.run(media.file_unique_id, post.chat.id, post.message_id);
    } else {
      await tg("editMessageCaption", { ...target, ...caption });
    }
  } catch (err) {
    if (err instanceof TgError && err.message.includes("message is not modified")) return;
    throw err;
  }
}

const albums = new Map<string, { posts: Message[]; timer: NodeJS.Timeout }>();

async function flushAlbum(key: string): Promise<void> {
  const entry = albums.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  albums.delete(key);
  try {
    await sendAlbum(entry.posts);
  } catch (err) {
    console.error("album send failed:", err);
  }
}

function enqueueAlbum(post: Message): void {
  const key = `${post.chat.id}:${post.media_group_id}`;
  const entry = albums.get(key);
  if (entry) {
    clearTimeout(entry.timer);
    entry.posts.push(post);
    entry.timer = setTimeout(() => void flushAlbum(key), ALBUM_DEBOUNCE_MS);
  } else {
    albums.set(key, {
      posts: [post],
      timer: setTimeout(() => void flushAlbum(key), ALBUM_DEBOUNCE_MS),
    });
  }
}

async function handle(update: Update): Promise<void> {
  const post = update.channel_post;
  const edited = update.edited_channel_post;
  if (post && (!SOURCE_CHAT_ID || String(post.chat.id) === SOURCE_CHAT_ID)) {
    if (post.media_group_id) enqueueAlbum(post);
    else await sendSingle(post);
  } else if (edited && (!SOURCE_CHAT_ID || String(edited.chat.id) === SOURCE_CHAT_ID)) {
    await applyEdit(edited);
  }
}

async function shutdown(): Promise<void> {
  console.log("shutting down, flushing albums");
  await Promise.all([...albums.keys()].map(flushAlbum));
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

async function main(): Promise<void> {
  // getUpdates conflicts with a registered webhook (e.g. the old Vercel one).
  await tg("deleteWebhook");
  console.log(`polling; target=${TARGET_CHAT_ID} source=${SOURCE_CHAT_ID ?? "any"}`);
  let offset = 0;
  for (;;) {
    let updates: Update[];
    try {
      updates = await tg<Update[]>("getUpdates", {
        offset,
        timeout: POLL_TIMEOUT_S,
        allowed_updates: ["channel_post", "edited_channel_post"],
      });
    } catch (err) {
      console.error("getUpdates failed:", err);
      await sleep(RETRY_DELAY_MS);
      continue;
    }
    for (const u of updates) {
      try {
        await handle(u);
      } catch (err) {
        console.error(`update ${u.update_id} failed:`, err);
      }
      offset = u.update_id + 1;
    }
  }
}

void main();
