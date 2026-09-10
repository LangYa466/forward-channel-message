import { loadEnv } from "./_load-env";

loadEnv();

async function main() {
  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    console.error("Missing BOT_TOKEN env var.");
    process.exit(1);
  }
  const resp = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`);
  const data = await resp.json();
  console.log(JSON.stringify(data, null, 2));
}

main();
