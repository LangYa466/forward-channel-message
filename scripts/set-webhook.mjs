// Usage: npm run set-webhook -- https://forward-channel-message.<subdomain>.workers.dev
// Reads BOT_TOKEN and WEBHOOK_SECRET from .env (git-ignored).
process.loadEnvFile();

const url = process.argv[2];
const { BOT_TOKEN, WEBHOOK_SECRET } = process.env;
if (!url || !BOT_TOKEN || !WEBHOOK_SECRET) {
  console.error("need a URL argument and BOT_TOKEN / WEBHOOK_SECRET in .env");
  process.exit(1);
}

const resp = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    url,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ["channel_post", "edited_channel_post"],
  }),
});
const data = await resp.json();
console.log(data);
if (!data.ok) process.exit(1);
