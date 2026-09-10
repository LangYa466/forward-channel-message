# forward-channel-message

把 Telegram 頻道的訊息即時轉發到私人群組，用 [Vercel Functions](https://vercel.com/docs/functions) 走 webhook 實作，不需要常駐 process，免費方案就能跑。

## 運作方式

```
頻道發文 → Telegram → webhook → Vercel Function (api/webhook.ts) → forwardMessage → 私人群組
```

Telegram 收到頻道新貼文（`channel_post` / `edited_channel_post`）時會 POST 到 `api/webhook`，
Function 驗證 `X-Telegram-Bot-Api-Secret-Token` 後，呼叫 Bot API 的 `forwardMessage` 把訊息轉發到指定群組。

## 環境變數

在 Vercel 專案設定（或本地 `.env`，已被 `.gitignore` 排除，**不要 commit**）中設定：

| 變數 | 說明 |
| --- | --- |
| `BOT_TOKEN` | 從 [@BotFather](https://t.me/BotFather) 取得的 bot token |
| `TARGET_CHAT_ID` | 目標群組的 chat id（負數，supergroup 通常是 `-100` 開頭） |
| `WEBHOOK_SECRET` | 隨機字串，用來驗證 webhook 請求真的來自 Telegram |
| `SOURCE_CHAT_ID` | 選填，限制只轉發特定頻道的訊息（不填則全部頻道貼文都轉發） |

可參考 `.env.example`。

## 部署

```bash
npm install
vercel link
vercel env add BOT_TOKEN production
vercel env add TARGET_CHAT_ID production
vercel env add WEBHOOK_SECRET production
vercel deploy --prod
```

## 設定 webhook

部署完成後，把 Telegram webhook 指到你的部署網址：

```bash
# .env 需含 BOT_TOKEN、DEPLOY_URL（部署後的網址）、WEBHOOK_SECRET
npm run set-webhook
npm run webhook-info   # 檢查目前 webhook 狀態
```

## 前置條件

- bot 必須是來源頻道的**管理員**才能收到 `channel_post` 事件
- bot 必須被加入目標群組，且有發送訊息的權限
