# forward-channel-message

把 Telegram 頻道的貼文轉發到私人群組。用 long polling 常駐執行，以 systemd 管理。

- **保留來源**：用 `forwardMessages` 做真正的轉發，群組裡會顯示「轉發自 頻道名」。
- **相簿合併**：同一個 `media_group_id` 的多媒體會緩衝 1.5 秒後一起轉發，維持成一個相簿。
- **支援編輯**：Telegram 不允許 bot 編輯轉發出來的訊息，所以頻道貼文被編輯時，
  bot 會刪除先前的轉發（相簿則整組刪除），再重新轉發編輯後的版本。
  新的轉發會出現在群組最底部，而不是原位置。
  來源與目標訊息的對應存在本地 SQLite（`data/messages.db`）。

## 環境變數（`.env`）

| 變數 | 說明 |
| --- | --- |
| `BOT_TOKEN` | @BotFather 取得的 bot token |
| `TARGET_CHAT_ID` | 目標群組 chat id（supergroup 通常是 `-100` 開頭） |
| `SOURCE_CHAT_ID` | 選填，只處理指定頻道 |
| `DB_PATH` | 選填，SQLite 路徑，預設 `data/messages.db` |

## 部署（systemd）

需要 Node >= 22.18（原生執行 TS 與 `node:sqlite`，無 npm 執行期依賴）。

```bash
git clone https://github.com/LangYa466/forward-channel-message /opt/forward-channel-message
cd /opt/forward-channel-message
cp .env.example .env   # 填入 BOT_TOKEN / TARGET_CHAT_ID
cp deploy/forward-channel-message.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now forward-channel-message
journalctl -u forward-channel-message -f
```

更新：`git pull && systemctl restart forward-channel-message`

啟動時會呼叫 `deleteWebhook`（long polling 與 webhook 互斥）。

## 前置條件

- bot 必須是來源頻道的**管理員**
- bot 必須在目標群組且可發言、可刪除自己的訊息
- 只有 bot 部署後才收到的貼文才有對應紀錄，更早的貼文被編輯時會略過
- 目標群組若開了「禁止轉發 / 保護內容」（來源頻道），forward 會失敗
