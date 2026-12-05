// Long-polling Telegram bot: forwards channel posts to a target chat (source stays visible).
// - Albums (media_group_id) are buffered and forwarded together so they stay ONE album.
// - Bots cannot edit forwarded messages, so an edited post deletes the earlier forward
//   (the whole album, if any) and forwards the current version again.
// Runs on Node >= 22.18 (native TS type stripping + node:sqlite), no dependencies.
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.telegram.org";
const ALBUM_DEBOUNCE_MS = 1500;
const POLL_TIMEOUT_S = 50;
const RETRY_DELAY_MS = 5000;

interface Message {
  message_id: number;
  chat: { id: number };
  media_group_id?: string;
}
interface Update {
  update_id: number;
  channel_post?: Message;
  edited_channel_post?: Message;
}
interface MappingRow {
  source_message_id: number;
  target_chat_id: string;
  target_message_id: number;
}

class TgError extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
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
  CREATE TABLE IF NOT EXISTS forwarded (
    source_chat_id    INTEGER NOT NULL,
    source_message_id INTEGER NOT NULL,
    target_chat_id    TEXT    NOT NULL,
    target_message_id INTEGER NOT NULL,
    media_group_id    TEXT,
    PRIMARY KEY (source_chat_id, source_message_id)
  );
  CREATE INDEX IF NOT EXISTS forwarded_group ON forwarded (source_chat_id, media_group_id);
`);
const getMapping = db.prepare(
  "SELECT source_message_id, target_chat_id, target_message_id FROM forwarded WHERE source_chat_id = ? AND source_message_id = ?",
);
const getGroupMappings = db.prepare(
  "SELECT source_message_id, target_chat_id, target_message_id FROM forwarded WHERE source_chat_id = ? AND media_group_id = ? ORDER BY source_message_id",
);
const putMapping = db.prepare(
  "INSERT OR REPLACE INTO forwarded (source_chat_id, source_message_id, target_chat_id, target_message_id, media_group_id) VALUES (?, ?, ?, ?, ?)",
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
    throw new TgError(data.description ?? "unknown error", data.error_code ?? 0);
  }
}

// Posts must be ordered by message_id; forwardMessages keeps that order and album grouping.
async function forwardPosts(chatId: number, posts: Message[]): Promise<void> {
  const res = await tg<{ message_id: number }[]>("forwardMessages", {
    chat_id: TARGET_CHAT_ID,
    from_chat_id: chatId,
    message_ids: posts.map((p) => p.message_id),
  });
  if (res.length !== posts.length) {
    // Telegram skips messages it cannot forward; positional mapping would be wrong.
    console.error(`forwardMessages returned ${res.length}/${posts.length} messages; mapping not stored`);
    return;
  }
  posts.forEach((p, i) =>
    putMapping.run(chatId, p.message_id, TARGET_CHAT_ID, res[i].message_id, p.media_group_id ?? null),
  );
}

async function sendPosts(posts: Message[]): Promise<void> {
  const fresh = posts
    .filter((p) => !getMapping.get(p.chat.id, p.message_id)) // skip redelivered updates
    .sort((a, b) => a.message_id - b.message_id);
  if (fresh.length > 0) await forwardPosts(fresh[0].chat.id, fresh);
}

async function applyEdit(post: Message): Promise<void> {
  const own = getMapping.get(post.chat.id, post.message_id) as MappingRow | undefined;
  if (!own) {
    console.warn(`edit for unknown message ${post.chat.id}/${post.message_id}; skipped (not forwarded by this bot)`);
    return;
  }
  const rows = post.media_group_id
    ? (getGroupMappings.all(post.chat.id, post.media_group_id) as unknown as MappingRow[])
    : [own];
  try {
    await tg("deleteMessages", {
      chat_id: own.target_chat_id,
      message_ids: rows.map((r) => r.target_message_id),
    });
  } catch (err) {
    // already deleted by hand, or older than 48h: still re-forward the new version
    console.warn("deleting old forward failed:", err);
  }
  await forwardPosts(
    post.chat.id,
    rows.map((r) => ({ message_id: r.source_message_id, chat: post.chat, media_group_id: post.media_group_id })),
  );
}

const albums = new Map<string, { posts: Message[]; timer: NodeJS.Timeout }>();

async function flushAlbum(key: string): Promise<void> {
  const entry = albums.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  albums.delete(key);
  try {
    await sendPosts(entry.posts);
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
    else await sendPosts([post]);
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
  // getUpdates conflicts with a registered webhook.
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
