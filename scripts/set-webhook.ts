// Registers the Vercel deployment URL as the Telegram bot webhook.
// Reads config from environment variables (see .env / .env.example).
import { loadEnv } from "./_load-env";

loadEnv();

async function main() {
  const botToken = process.env.BOT_TOKEN;
  const deployUrl = process.env.DEPLOY_URL; // e.g. https://your-app.vercel.app
  const secret = process.env.WEBHOOK_SECRET;

  if (!botToken || !deployUrl) {
    console.error("Missing BOT_TOKEN or DEPLOY_URL env var.");
    process.exit(1);
  }

  const url = `${deployUrl.replace(/\/$/, "")}/api/webhook`;
  const body: Record<string, unknown> = {
    url,
    allowed_updates: ["channel_post", "edited_channel_post"],
  };
  if (secret) body.secret_token = secret;

  const resp = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await resp.json()) as { ok: boolean; [key: string]: unknown };
  console.log(JSON.stringify(data, null, 2));
  if (!data.ok) process.exit(1);
}

main();
