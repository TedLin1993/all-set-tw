<p align="center">
  <a href="https://tedlin1993.github.io/all-set-tw/"><img src="apps/web/public/icon-512x512.png" alt="不用記帳 Logo" width="160"></a>
</p>

# 不用記帳

**ALL SET — 自動同步銀行、信用卡、投資與電子發票的自架個人財務整合工具。**

[介紹頁](https://tedlin1993.github.io/all-set-tw/) · [支援資料來源](#支援資料來源) · [免費部署](#免費部署) · [安全機制](#安全機制) · [AI 助理](docs/006-mcp.md)

<a href="https://tedlin1993.github.io/all-set-tw/#video"><img src="images/intro-cover.webp" alt="不用記帳介紹影片封面，點擊前往介紹頁觀看示範影片"></a>

<p align="center"><a href="https://tedlin1993.github.io/all-set-tw/#video">▶ 觀看示範影片</a></p>

[![請我喝杯咖啡](images/sponsor.svg)](https://tedlin1993.github.io/all-set-tw/sponsor/)

使用 [Cloudflare 免費方案](https://developers.cloudflare.com/workers/platform/pricing/) 即可使用全部功能，無需自行準備伺服器。每日用量受免費額度限制。

## 目前介面

桌機和手機都能查看淨資產與資產走勢。打開總覽，就能看到這個月存下多少錢、哪幾類支出最多。

| 桌面版總覽                                                                                                                         | 手機版總覽                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| <a href="images/screenshots/01-dashboard.png"><img src="images/screenshots/01-dashboard.png" alt="桌面版總覽畫面" width="720"></a> | <a href="images/screenshots/02-overview-mobile.png"><img src="images/screenshots/02-overview-mobile.png" alt="手機版總覽畫面" width="260"></a> |

### 每一筆收支，都在同一頁

銀行、信用卡、投資與發票依日期排在一起，刷卡和發票配對後只算一次。

<table>
  <tr>
    <th width="65%">活動明細</th>
    <th width="35%">資產清冊</th>
  </tr>
  <tr>
    <td rowspan="3"><a href="images/screenshots/06-activity-list.png"><img src="images/screenshots/06-activity-list.png" alt="依日期列出銀行、信用卡、投資與發票活動，含分類、帳戶與金額"></a></td>
    <td><a href="images/screenshots/03-assets.png"><img src="images/screenshots/03-assets.png" alt="按金融機構查看帳戶餘額與投資持倉"></a></td>
  </tr>
  <tr>
    <th>排程同步與 AI 自動分類</th>
  </tr>
  <tr>
    <td><a href="images/screenshots/05-settings.png"><img src="images/screenshots/05-settings.png" alt="設定總覽顯示資料來源同步狀態、每日排程與 AI 分類結果"></a></td>
  </tr>
</table>

以上畫面使用匿名 Demo 資料，點選圖片可放大查看。

## 主要功能

- **財務總覽**：一頁查看淨資產、歷史趨勢與本月收支。
- **資產整合**：集中查看存款、信用卡、貸款、投資與加密貨幣，也能手動記錄不動產、保險等資產。
- **收支分析**：統整交易與發票紀錄，可查看分類統計與搜尋發票品項。
- **發票配對**：自動配對電子發票與刷卡、轉帳交易，避免重複計算支出。
- **自動分類**：透過 AI 或自訂規則將消費分類，也能手動調整。
- **排程同步**：定時更新資料，查看每次新增的紀錄與資產變化。
- **手機與推播**：可加入手機主畫面，接收同步結果、繳款與定存到期提醒。
- **AI 助理**：透過 [MCP](docs/006-mcp.md) 讓 ChatGPT、Codex 等助理查詢財務資料、記錄現金收支、管理分類與觸發同步。

## 支援資料來源

| 資料來源          | 支援內容                                                                             | 登入與驗證                              |
| ----------------- | ------------------------------------------------------------------------------------ | --------------------------------------- |
| 電子發票載具      | 發票・品項明細                                                                       | App 登入                                |
| 集保 e 存摺       | 持倉・投資交易・存款（[交割帳戶支援銀行](https://epassbook.tdcc.com.tw/zh/g1.aspx)） | App 登入；首次可能需要 OTP              |
| 玉山銀行          | 存款・信用卡                                                                         | 網銀登入                                |
| 國泰世華銀行      | 存款・信用卡・貸款                                                                   | 網銀登入；AI 自動辨識驗證碼；OTP 需人工 |
| 永豐行動銀行      | 存款・信用卡・貸款                                                                   | 網銀登入；AI 自動辨識驗證碼             |
| 台新銀行          | 存款・信用卡                                                                         | 網銀登入；AI 自動辨識驗證碼             |
| 中國信託銀行      | 存款・信用卡・貸款                                                                   | App API；App／Email 兩階段驗證          |
| 王道銀行          | 存款                                                                                 | App 登入；AI 自動辨識驗證碼             |
| 華南銀行          | 存款・信用卡                                                                         | 網銀登入；AI 自動辨識驗證碼             |
| 新光銀行          | 存款・信用卡                                                                         | App 登入                                |
| 第一銀行          | 存款・信用卡                                                                         | 網銀登入；AI 自動辨識驗證碼             |
| 凱基銀行          | 存款                                                                                 | 網銀登入；AI 自動辨識驗證碼             |
| 兆豐銀行          | 存款・信用卡・貸款                                                                   | App 登入；AI 自動辨識驗證碼             |
| 將來銀行          | 存款                                                                                 | 網銀登入；AI 自動辨識驗證碼             |
| 樂天國際銀行      | 存款・貸款                                                                           | 網銀登入；AI 自動辨識驗證碼             |
| 台北富邦銀行      | 存款・信用卡                                                                         | 網銀或信用卡會員登入；AI 自動辨識驗證碼 |
| 遠東商銀          | 存款・信用卡                                                                         | 網銀登入；AI 自動辨識驗證碼             |
| 聯邦 New New Bank | 存款・信用卡・貸款                                                                   | App API 登入                            |
| Binance           | 加密貨幣持倉                                                                         | 唯讀 API Key                            |
| MAX 交易所        | 加密貨幣持倉                                                                         | 唯讀 API Key                            |
| 彰化銀行          | 存款・信用卡・貸款                                                                   | 網銀登入；AI 自動辨識驗證碼             |
| 永豐金證券        | 台股・美股持倉・損益・投資交易（含豐存股）                                           | 帳密登入；首次憑證可能需生日與 OTP      |

「存款」含帳戶餘額與交易明細，「信用卡」含帳單與消費明細，「貸款」含餘額與還款條件；各銀行可取得的幣別與交易期間依其網銀或 App 提供的範圍而定。

## 使用限制

- 連接器依賴外部網頁、App API 與回應格式；資料來源改版後可能需要更新才能恢復同步。
- 系統不會繞過圖形驗證碼、OTP、裝置驗證等互動式安全機制；需要人工處理時會停止同步並顯示提示。
- 同步最多執行 10 分鐘；電子發票與集保包含 Queue 等待時間。停滯工作由排程恢復，也可在資料來源面板重試；逾時後需重新啟動同步。
- 部分銀行自動登入可能中斷你正在使用的官方 App 或網銀工作階段。
- 資料更新時間與完整性取決於外部服務，不應視為銀行、券商或財政部的即時正式對帳資料。
- Binance、MAX 請建立**只開啟讀取權限**的 API Key；兩者透過 Cloudflare Browser Run 同步，與瀏覽器型銀行共用每日免費額度。

## 免費部署

本專案使用的 Workers、D1、Queues、Workers AI 與 Browser Run 均提供免費額度。各項免費額度並非無限；超過服務限制時，相關功能可能暫停至額度重置。

不用寫程式，也不用買主機，照著四個步驟按就可以。建議用電腦操作，設定好之後手機也能看。

### 步驟一：註冊兩個免費帳號

- [Cloudflare](https://dash.cloudflare.com/sign-up)：用來放你的網站和資料。
- [GitHub](https://github.com/signup)：用來放程式的副本。

已經有帳號就直接登入。

### 步驟二：按下部署按鈕

「部署」就是把程式安裝到你的 Cloudflare 帳號：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/TedLin1993/all-set-tw)

第一次要讓 Cloudflare 連接 GitHub：點 **Git account**，選 **New GitHub connection**（下圖橘框），再照 GitHub 的畫面同意授權。

上方如果出現 **Upgrade now!**，不用理它，免費方案就能用。

<img src="images/deploy-github-connect.png" alt="Cloudflare 部署表單：展開 Git account 選單，選 New GitHub connection" width="500">

### 步驟三：打開登入保護，再按 Deploy

在同一頁開啟 **Protect with Cloudflare Access**，這一步讓網站只有你能打開，請不要略過：

- **Scope** 改選 **All traffic**
- **Authentication policy** 選 **Cloudflare account**
- **Session duration** 是登入後多久要重新登入，可保留預設的 **24 hours**，想久一點可選 **7 days**

選好會像這樣，再按 **Deploy**：

<img src="images/deploy-access-on-create.png" alt="開啟登入保護，選擇 All traffic 與 Cloudflare account" width="500">

### 步驟四：打開網站，加入你的銀行

1. 部署約需幾分鐘。完成後先重新整理頁面，右上角才會出現 **Visit** 按鈕，按下去打開網站
2. 到「設定 → 資料來源」，按「新增資料來源」加入銀行或電子發票
3. 按同步，取得最新資料

<a href="images/deploy-success.png"><img src="images/deploy-success.png" alt="Cloudflare 部署成功畫面與右上角的 Visit 按鈕" width="700"></a>

部署後可[延長登入期限](docs/005-deployment.md#延長登入期限)。登入遇到問題或需要更新版本時，請參考[進階部署與更新](docs/005-deployment.md)。

## 開發指南

- **前端**：Svelte 5、TypeScript、Tailwind CSS 4、shadcn-svelte
- **後端**：Cloudflare Workers、Hono、D1、Access、Browser Run、Workers AI、Cron Triggers、Queues

[本機開發](docs/005-deployment.md#本機開發) · [前端架構](docs/003-frontend-architecture.md) · [後端架構](docs/002-backend-architecture.md) · [連接器開發](docs/004-connector-development.md) · [提交前檢查](AGENTS.md#提交與-pr-前必跑檢查)

## 安全機制

- **登入保護**：網站透過 Cloudflare Access 限制存取，只有獲授權的使用者能登入。
- **帳密加密**：連接器帳密以 AES-GCM 加密後儲存，資料庫不保存明文帳密。
- **資料移除**：「解除連結」會刪除帳密與登入狀態並停止同步。也可一併刪除該來源已同步的資料，刪除後無法復原。
- **AI 助理**：連線後具有與網頁版相同的存取權限，查詢結果會傳送至該 AI 服務。
- **金鑰管理**：目前不支援金鑰輪替，刪除或更換加密金鑰後需重新設定所有連接器。

## 支持這個專案

「不用記帳」完全免費開源。

如果這個專案幫你省下了記帳的時間，歡迎給個 Star、回報問題或提交 PR，也可以請我喝杯咖啡，支持我持續開發與維護。

[![請我喝杯咖啡](images/sponsor.svg)](https://tedlin1993.github.io/all-set-tw/sponsor/)

聯絡信箱：`contact@tedlinweb.uk`

## 免責聲明

本程式僅供個人研究與自用，未與臺灣集中保管結算所、財政部、金融監督管理委員會、各銀行或任何金融機構合作，亦未獲前述機構授權或背書。本程式所呈現之資料以您自行提供之憑證取得，作者不保證資料之即時性、正確性與完整性，亦不對因使用本程式所產生之任何直接或間接損失負責。請勿將本程式用於任何商業用途。

## License

本專案採用 [MIT License](LICENSE)，並保留原專案的著作權與授權聲明。

> 本專案以 [kevchentw/taiwan-fin-hub](https://github.com/kevchentw/taiwan-fin-hub) 為基礎發展而來。感謝原作者與貢獻者奠定專案基礎。
