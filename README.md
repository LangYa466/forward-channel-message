# forward-channel-message

Forward Telegram channel posts to a private group with a Cloudflare Worker.

- Real forwards, so "Forwarded from" stays visible
- Albums stay one album
- Edited posts are re-forwarded with the new content

## Deploy

```bash
npm install
npx wrangler kv namespace create FORWARDS   # put the id into wrangler.jsonc
npm run deploy
npx wrangler secret put BOT_TOKEN
npx wrangler secret put TARGET_CHAT_ID
npx wrangler secret put WEBHOOK_SECRET
cp .env.example .env                        # BOT_TOKEN + WEBHOOK_SECRET, git-ignored
npm run set-webhook -- https://forward-channel-message.<your-subdomain>.workers.dev
```

The bot must be an admin of the source channel and able to post in the target group.

## License

MIT
