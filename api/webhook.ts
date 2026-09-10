import type { VercelRequest, VercelResponse } from "@vercel/node";

const TELEGRAM_API = "https://api.telegram.org";

interface TelegramChat {
  id: number;
}

interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
}

interface TelegramUpdate {
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(405).send("Method Not Allowed");
    return;
  }

  const secret = process.env.WEBHOOK_SECRET;
  if (secret) {
    const got = req.headers["x-telegram-bot-api-secret-token"];
    if (got !== secret) {
      res.status(401).send("Unauthorized");
      return;
    }
  }

  const botToken = process.env.BOT_TOKEN;
  const targetChatId = process.env.TARGET_CHAT_ID;
  const sourceChatId = process.env.SOURCE_CHAT_ID; // optional filter, e.g. numeric channel id

  if (!botToken || !targetChatId) {
    console.error("Missing BOT_TOKEN or TARGET_CHAT_ID env var");
    res.status(500).send("Server misconfigured");
    return;
  }

  const update = req.body as TelegramUpdate;
  const post = update?.channel_post ?? update?.edited_channel_post;

  if (!post) {
    res.status(200).send("ignored");
    return;
  }

  if (sourceChatId && String(post.chat.id) !== String(sourceChatId)) {
    res.status(200).send("ignored: different source chat");
    return;
  }

  try {
    const resp = await fetch(`${TELEGRAM_API}/bot${botToken}/forwardMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChatId,
        from_chat_id: post.chat.id,
        message_id: post.message_id,
      }),
    });
    const data = (await resp.json()) as { ok: boolean; [key: string]: unknown };
    if (!data.ok) {
      console.error("forwardMessage failed:", data);
      res.status(200).send("forward failed, logged");
      return;
    }
    res.status(200).send("ok");
  } catch (err) {
    console.error("Error forwarding message:", err);
    res.status(200).send("error, logged");
  }
}
