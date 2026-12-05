# forward-channel-message

Forward Telegram channel posts to a private group with a Cloudflare Worker. Albums stay one album, edits are synced, and the "Forwarded from" source stays visible.

## Features

- **Real forwards**: uses `forwardMessages`, so the group shows "Forwarded from &lt;channel&gt;".
- **Albums stay together**: items sharing a `media_group_id` are buffered in a Durable Object (one per album) and forwarded together once no new item arrives for 1.5 s.
- **Edits are synced**: bots cannot edit forwarded messages, so when a channel post is edited the Worker deletes the earlier forward (the whole album, if any) and forwards the updated version. The new forward appears at the bottom of the group.
- **Serverless**: a webhook-driven Worker with no server to run. The source-to-target message mapping lives in Workers KV.

```
channel post → Telegram webhook → Worker ─┬─ single: forwardMessages → mapping in KV
                                          ├─ album:  AlbumBuffer DO → 1.5 s → forwardMessages → KV
                                          └─ edit:   read KV → deleteMessages → forwardMessages
```

KV has no atomic operations, so it cannot safely coordinate album items that Telegram delivers concurrently. A Durable Object serializes them instead.

## Deploy

```bash
npm install
npx wrangler kv namespace create FORWARDS   # put the id into wrangler.jsonc
npm run deploy
cp .env.example .env                        # fill in BOT_TOKEN / TARGET_CHAT_ID / WEBHOOK_SECRET
npx wrangler secret put BOT_TOKEN           # repeat for TARGET_CHAT_ID, WEBHOOK_SECRET (and optional SOURCE_CHAT_ID)
npm run set-webhook -- https://forward-channel-message.<your-subdomain>.workers.dev
```

`.env` is only used locally and is git-ignored. Never commit it.

| Secret | Description |
| --- | --- |
| `BOT_TOKEN` | Bot token from [@BotFather](https://t.me/BotFather) |
| `TARGET_CHAT_ID` | Target group chat id (supergroups usually start with `-100`) |
| `WEBHOOK_SECRET` | Random string the Worker uses to verify requests come from Telegram |
| `SOURCE_CHAT_ID` | Optional: only handle posts from this channel |

Logs: `npx wrangler tail`

## Requirements and limits

- The bot must be an **admin** of the source channel, and a member of the target group that can post and delete its own messages.
- Only posts forwarded after deployment have a mapping. Edits to older posts are skipped.
- Forwarding fails if the source channel has "Restrict saving content" enabled.
- On the Workers Free plan, KV allows 1,000 writes per day. Each forwarded message costs one write, plus one per album.
