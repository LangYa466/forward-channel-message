# forward-channel-message

把 Telegram 頻道的貼文轉發到私人群組。執行在 Cloudflare Worker 上（webhook），對應資料存在 Workers KV。

- **保留來源**：用 `forwardMessages` 做真正的轉發，群組裡會顯示「轉發自 頻道名」。
- **相簿合併**：同一個 `media_group_id` 的項目先放進 Durable Object（每個相簿一個），
  1.5 秒內沒有新項目就一起轉發，維持成一個相簿。KV 沒有原子操作，無法安全地協調並發的相簿項目，所以這部分用 Durable Object。
- **支援編輯**：Telegram 不允許 bot 編輯轉發出來的訊息，所以頻道貼文被編輯時，
  Worker 會刪除先前的轉發（相簿則整組刪除），再重新轉發編輯後的版本，新轉發會出現在群組最底部。

```
頻道發文 → Telegram webhook → Worker ─┬─ 單則：forwardMessages → KV 記錄對應
                                      ├─ 相簿：AlbumBuffer DO → 1.5s 後 forwardMessages → KV
                                      └─ 編輯：讀 KV → deleteMessages → forwardMessages
```

## 部署

```bash
npm install
npx wrangler kv namespace create FORWARDS   # 把 id 填進 wrangler.jsonc
npm run deploy
cp .env.example .env                        # 填入 BOT_TOKEN / TARGET_CHAT_ID / WEBHOOK_SECRET
npx wrangler secret put BOT_TOKEN           # TARGET_CHAT_ID、WEBHOOK_SECRET（選填 SOURCE_CHAT_ID）同樣設定
npm run set-webhook -- https://forward-channel-message.<你的子網域>.workers.dev
```

`.env` 只在本機使用，已被 git 忽略，不要 commit。

| Secret | 說明 |
| --- | --- |
| `BOT_TOKEN` | @BotFather 取得的 bot token |
| `TARGET_CHAT_ID` | 目標群組 chat id（supergroup 通常是 `-100` 開頭） |
| `WEBHOOK_SECRET` | 隨機字串，Worker 用它驗證請求確實來自 Telegram |
| `SOURCE_CHAT_ID` | 選填，只處理指定頻道 |

看日誌：`npx wrangler tail`

## 前置條件與限制

- bot 必須是來源頻道的**管理員**，且在目標群組可發言、可刪除自己的訊息
- 只有部署後轉發的貼文才有對應紀錄，更早的貼文被編輯時會略過
- 來源頻道若開了「限制保存內容」，forward 會失敗
- Workers 免費方案的 KV 每天上限 1,000 次寫入；每則轉發寫 1 次，相簿多寫 1 次
