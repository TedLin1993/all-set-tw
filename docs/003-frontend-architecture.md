# 前端架構

`apps/web` 是 Svelte 5 + Vite 的 client-side application。Worker 提供 `/api` 與建置後的靜態資源；目前不使用 SvelteKit routing。

## 目錄責任

```text
apps/web/src/
├── app/       # composition root、導覽、全域 provider 與應用層型別
├── data/      # 依 API resource 分組的 query options 與 response DTO
├── features/  # 依使用者功能分組的頁面、元件與 feature model
├── shared/    # 無 feature 所屬的 UI、API client、格式化、state 與 actions
├── main.ts
└── styles.css
```

## 相依方向

`apps/web/src/shared/` 提供前端共用 UI 與工具；根目錄的 `shared/` 提供前後端共用契約與純邏輯，透過 `@taiwan-fin-hub/shared` 引用。

- `app` 負責組裝 feature 與 shared infrastructure。
- `features` 可以依賴 `data`、`shared` 和純應用層型別，但不應直接依賴其他 feature 的內部元件。
- `data` 可以依賴前端的 `shared/api` 與 `@taiwan-fin-hub/shared`，不得依賴 UI feature。
- `shared` 不得依賴 feature；若工具只被一個 feature 使用，應放回該 feature 的 `model` 或 `components`。
- 前後端都使用且穩定的 API contract 應逐步移到根目錄的 `shared/`；只用於前端組合畫面的 view model 可留在 `apps/web/src/data`。
- 根目錄的 `shared/` 是唯一跨前後端共用的 workspace 套件；資料庫與連接器由 `apps/worker` 管理，前端不得引用 Worker 內部模組。

其中 `data`、`shared` 不引用 `features`，以及前端不引用 Worker 內部模組，由根目錄 `.oxlintrc.json` 以 oxlint 檢查（`npm run lint`，涵蓋 `.svelte` 的 `<script>` 與動態 `import()`）；feature 之間的內部元件引用仍靠 review。

### API 契約

銀行與信用卡帳單 API 的 response 契約定義於 `shared/api/bank.ts`，前端 `data/bank/types.ts` 僅提供既有名稱的 type re-export。Worker 在銀行 route 的 JSON 回傳處以 `satisfies` 檢查相同契約；欄位保留現有回應的 `null` 與帳單數值 flag，不將 connector 正規化資料或 ORM row 當作 API response 型別。資料來源 ID 保持現有回應的 string，catalog 的 `ConnectorId` 用於已驗證的 connector 註冊與操作。

同步排程、連接器設定狀態與分類規則的 response 契約分別定義於 `shared/api/` 的 `sync.ts`、`connectors.ts` 與 `classification.ts`，`data/connectors/types.ts` 與 `data/classification/types.ts` 同樣以既有名稱 re-export；發票配對偏好 `InvoiceTransactionPreference` 由 `data/invoices/types.ts` re-export。
`ApiRequestError.code` 的型別為共用的 `ApiErrorCode` 加上前端自用的 `REQUEST_FAILED`，sync job 的 `lastErrorCode` 與 `manualRun.errorCode` 為 `SyncErrorCode`；比對錯誤代碼時直接比較這些欄位，拼錯或已移除的代碼會在型別檢查失敗。
排程間隔選項與顯示文字集中於 `features/settings/model/schedule.ts`，由共用的 `SYNC_INTERVAL_MINUTES` 產生；新增間隔時若缺少顯示文字，型別檢查會失敗。

## Svelte 檔案

- 頁面入口命名為 `*Page.svelte`，feature 專用子元件放在相鄰的 `components/`。
- 純計算、mapping 和 filtering 放在一般 `.ts`；金融計算依下方測試政策保留必要驗證。
- 只有需要在元件外使用 runes 的共享 reactive state 才使用 `.svelte.ts`。
- 全域 reactive state 應保持少量且明確；server state 由 TanStack Svelte Query 管理。

## Imports

跨目錄 import 使用 `@/` 指向 `apps/web/src`；同一小型目錄內可使用相對路徑。避免建立會隱藏 feature 邊界的大型 barrel file。

## 測試與驗證

- Vitest 金融計算測試與被測檔案 colocate，命名為 `*.test.ts`，使用 Node environment。
- Playwright browser tests 放在 `apps/web/e2e`，命名為 `*.spec.ts`。
- 單元測試只保留淨資產／負債符號、幣別換算、缺少匯率、配對去重與使用者排除後的金額結果。
- E2E 保留資產清冊與手動資產、銀行手動驗證、活動排除／恢復、發票配對／解除、資料載入失敗重試及排程離頁儲存的資料完整性。每個流程選一個 viewport，不另建元件測試重複驗證。
- E2E 以模擬 API 驗證真實頁面互動；不代表銀行登入或後端資料寫入已通過整合驗證。
- 不為 UI 包裝、固定文案、樣式、導覽內部狀態或一般 mapping／filtering 建立測試；可透過型別檢查、建置與實際操作確認。
- 新測試須能說明它防止哪個金額錯誤、資料損壞、安全問題或主要流程失效。以既有核心測試擴充為優先，不以 coverage 或案例數作為目標；完整原則見後端文件的「測試與驗證」。

前端 `typecheck` 使用 `svelte-check --tsgo` 進行 TypeScript 7 型別檢查；
`build` 先執行同一個 `typecheck`，再由 Vite 打包。
TypeScript 7 透過根目錄的 `@typescript/native` npm alias 安裝，
並保留 `svelte-check` 所需的 TypeScript 6 相依。
Vite 資源型別透過 `vite/client` 載入；`.svelte-check` 是不提交的產生檔。

完整前端驗證使用：

```bash
npm run verify:web
```

## 總覽

### 繳款提醒

「值得留意」的繳款提醒由共用的 `collectPaymentReminders`（`shared/payment-reminders.ts`）依帳戶快照與近三個月帳單產生，
排在同步狀態等提醒之前。以台北日期計算，信用卡與貸款在今天起 3 天內到期才列入；多筆時合併為一筆並顯示最優先的一筆，
幣別相同且金額齊全時附合計，點擊後在原地展開各筆名稱、金額與狀態。繳款提醒只供查看，不導向其他頁面。

- 信用卡只採用與目前繳款期限相同的帳單狀態，不以上一期「已繳」代替本期；已繳、應繳 ≤ 0、已繳足、溢繳或無欠款時不提醒。
- 帳單明確待繳時顯示剩餘應繳（應繳總額扣除已繳）與天數；狀態未知或帳戶快照超過 48 小時未更新時，
  只顯示「繳款期限將至，請確認」與資料更新時間，不判定為待繳或逾期。
- 明確待繳但已過期限時顯示「已過繳款期限」並請使用者確認，最多保留 7 天。
- 信用卡欠款不是 0（含未知），但帳戶與近三個月帳單都沒有繳款期限時，通常是帳單資料缺漏，不產生提醒；
  另列在 `missingDueDate`，只供 MCP 的 `get_upcoming_payments` 回傳，避免 AI 助理把沒有提醒解讀成沒有款項。
- 貸款沒有已繳狀態，期限內只提示確認扣款帳戶餘額；`loanPaymentStatus = collection_incomplete` 時不論期限都優先顯示「扣款未完成」。
- 信用卡或貸款有扣款帳戶時，同一扣款帳戶期限內的款項（含已過期限與扣款未完成）加總後與其可用餘額比較（沒有可用餘額時用帳戶餘額）。
  外幣款項由台幣帳戶扣繳時，以匯率表換算成台幣並加 2% 換匯緩衝（銀行賣出匯率通常高於參考匯率），差額以扣款帳戶幣別顯示。
  夠扣時隱藏待繳與待確認的提醒，並以「另有 N 筆扣款帳戶餘額足夠」註明；全部都夠扣時改顯示一筆「N 筆扣款，帳戶餘額足夠」。
  不夠扣時改為「台新銀行 末五碼 12345 餘額可能不足，差 NT$800」，排在扣款未完成之後。任一金額未知、無法換算（缺匯率）、
  扣款帳戶餘額未知或超過 48 小時未更新時不判斷，維持原提醒。

同一套規則也用於預設排程的推播摘要（見後端文件「同步結果通知」），判斷規則與推播文案的測試一併放在 Worker 的 `tests/features/notifications/`。

### 資產走勢的投入成本

總覽的資產走勢只選「股票/ETF」時，另畫出投入成本虛線（`stock_cost`，階梯序列，依圖上日期沿用前值、不另外增加日期），
並在合計下方與滑鼠提示框（`ChartTooltip` 的 `footer`）顯示投入成本與未實現損益（市值減成本）；同時選了存款等其他資產，或後端沒有成本資料時不顯示。成本線含美股買進、但美股市值還沒進入走勢的日期，後端另給其中的美股成本（`stock_cost_unvalued` → `stockCostUnvalued`）：成本線照畫，未實現損益（`getStockUnrealizedPnl`）先從成本扣除這部分，標示為「未實現損益（不含美股）」，台股損益照常顯示，圖表上方另加一行說明。成本的回推規則見後端文件「投資持倉與淨值走勢」。

### 最近一次排程同步

`LatestSyncReportCard` 顯示「最近一次排程同步」，展開「查看各資料來源」後直接列出各來源本次活動；
來源依 `compareConnectorOrder` 按 catalog 順序排列，與資料來源頁一致。
`SyncActivityDetails` 展示該次同步的活動名稱、標記與原幣金額；來源區塊展開時以一次
`GET /api/sync-reports/:batchId/activities` 載入全部來源明細並支援重試。
明細展示新增活動、已入帳、補上發票及原幣金額，沿用全域隱藏金額設定。
日期是活動發生日期，同步時間另列；已配對發票合併顯示，活動筆數不等同新增資料筆數。
舊報告沒有明細時明確說明，不顯示成「沒有變動」。
同步報告不顯示快照的匯率提示；目前資產的缺少匯率提示由總覽與資產清冊提供。

## 活動

活動頁預設顯示明細，切換至分析可查看分類與六個月現金流。手機版由上到下依序顯示支出分類與收入分類，桌面版並排顯示兩者。明細與分析共用選定月份，點選分類可進一步查看對應活動。
月份選擇器以台北當月為上限，可往前切換至最早活動所在年份的 1 月，沒有紀錄的月份仍能選取。初次讀取近六個月，歷史明細和分析依所選月份按需查詢，沿用 TanStack Query 的區間快取。現金流以雙長條呈現收入與支出，淨流入折線共用同一刻度。缺少匯率時標示受影響的月份與幣別，該月只計入可換算的金額。明細、現金流與手機分類趨勢共用六個月區間。區間內切換月份只更新選取狀態，跨出一個月時平移一格，跳到更遠月份時盡量將選定月份放在第三格，回到本月則重設為最近六個月。
搜尋預設涵蓋所有已同步紀錄，也可切換為選定月份，沿用活動搜尋 API 的日期範圍與發票品項搜尋。清除搜尋後回到原本的月份、檢視與篩選。

### 時間與發票配對

已配對發票的信用卡與銀行活動，在發票與交易同一天（台北日期）時優先使用發票含時區的時間；
發票沒有時刻時，沿用原交易時間。手動配對可選發票日當天的台幣支出，或發票日前 14 天
（網購等出貨後才開立發票）到後 45 天（金融卡等可能延後扣款）內金額相同的台幣支出；
已配對其他發票的交易不列入候選。跨日配對的活動沿用交易日期，使月份統計與銀行帳務及總覽一致。
活動頁查詢歷史區間時，銀行、發票與配對決定多讀前一個月及最多後兩個月（不超過本月），以涵蓋延後扣款與跨月配對。多讀的月份不列入六個月趨勢。活動頁與總覽遇到區間內發票連結到區間外的交易時，以 `missingLinkedTransactionIds`
找出缺少的交易，經 `GET /api/bank/transactions?ids=` 補讀後只用於配對，不在區間內呈現或計入，
避免發票被當成未配對而重複計入支出。區間內交易已連結區間前的發票時，配對決定 API 會一併回傳該決定，
使該交易不再被自動或規則配對。
此規則由共用活動資料組裝套用於列表、詳情與搜尋排序，解除配對後恢復銀行日期。
只提供日期的發票不補時刻，也不回寫銀行原始交易資料。

手動配對同日台幣刷卡且實付高於發票時，確認視窗可勾選儲存規則，使用發票賣方和可編輯的刷卡摘要前綴。
活動頁與總覽讀取相同規則，對既有和新資料套用雙向唯一配對，支出採刷卡金額。設定的「分類規則」可查看與移除已儲存的發票配對規則。

### 金額與幣別

活動頁手機列表、桌面列表與詳情統一以台幣顯示；外幣交易沿用分類圖表的目前匯率，
標示「約」並保留原幣副標示，詳情列出匯率與更新時間。資料庫原始金額與幣別不變，
不以待入帳授權金額替代外幣入帳金額。缺少匯率時顯示無法換算，月份總額與分類圖表
提示尚未包含的幣別並提供重試。零金額不需匯率即可計為 0，也不觸發缺少匯率提示。
隱藏金額同時遮蔽台幣與原幣。

### 不計入收支的活動

活動頁月收支在當月有排除統計計算的活動時，於收入、支出下方顯示筆數與「查看」。點選後清單以
`filterActivities` 的 `excludedOnly` 只列出當月 `excludedFromCalculation` 的活動，標題為「某月 · 不計入」，
讓使用者檢查自動互轉配對、繳卡費、證券交割與逾期未入帳的即時授權等排除結果，誤判時在明細取消「排除統計計算」。
在明細將銀行交易設為「排除統計計算」時，確認視窗（`CalculationUpdateDialog`）可同時建立或修改排除規則，並在目前載入資料有多筆相同摘要時直接提示筆數；若單筆已手動排除且尚未套用規則，明細另提供「自動排除相同摘要 → 建立規則」快捷入口。
即時授權超過 `STALE_CARD_AUTHORIZATION_MAX_DAYS`（14）天仍未入帳時（`stalePending`，常見於加油預授權、分期總額或取消授權），列表狀態顯示為「逾期未入帳」並歸入不計入收支清單；明細說明原因且不顯示「建立規則」入口，以免誤將該特店後續正常消費一併排除，勾選切換直接更新單筆設定。自動配對發票時，同日同額優先配給正常交易；分期總額的逾期授權若配到同額發票，發票跟著排除計算而不重複計入。
改選分類、收支或月份，或進入搜尋時清除此篩選。筆數與月份總額使用同一批當月銀行、信用卡與發票活動。

### 排除統計的純發票

未配對到銀行或信用卡交易的純發票活動，與銀行交易一樣可在明細勾選「排除統計計算」，
供現金消費等已在提款時計入支出的發票避免重複計算。設定存於 `invoices.excluded_from_calculation`，
由 `PATCH /api/invoices/:invoiceId/calculation` 直接切換，不經分類與規則確認；
月份總額、分類圖表、現金流趨勢與總覽收支都略過已排除的純發票。發票配對到交易後改以交易的計算設定為準。

### 證券成交與交割款

證券成交與銀行帳戶上的交割款是同一筆錢，`buildActivityItems` 以 `shared/activity/matching.ts` 的
`matchTradesToSettlements` 合併成一筆銀行活動：同幣別、金額（含正負號與費稅）完全相同，且入帳日在成交日
當天到其後 `TRADE_SETTLEMENT_MAX_DAYS`（7）天內。合併後沿用銀行交易的 id、入帳日、分類與計算設定，
因此可以排除統計與調整分類；成交資訊放在 `ActivityItem.trade`，副標與搜尋文字帶標的、買賣別與股數，
明細顯示「證券成交」卡片，該成交不再另列一筆投資活動。一筆交割款只配一筆成交；金額、幣別、方向或日期
對不上、同日多筆成交合併扣款、信用卡與手動記錄，以及沒有金額的來源（集保以 `1` 占位的價格）都不配對，
成交照舊單獨顯示且不計入收支。配對只發生在同一次載入的資料內：活動頁一次載入近 6 個月，
後端依月份區間查詢時，跨區間邊界的成交與交割款會各自顯示。

### 信用卡退費

後端標記 `refund` 的信用卡退費屬於支出側：月份總額、分類圖表與現金流趨勢都從該分類支出扣除，
不計入收入；活動篩選選「支出」時也會列出。分類圖表只畫淨支出為正的分類，
若某分類當月只有退費（例如上月消費、本月退款），不畫扇形但仍扣減月份總額，因此圖表總額由頁面傳入淨額，不以扇形加總。
退費多於當月消費時淨支出為負，月份總額、分類圖表與現金流趨勢以 `flowAmountSign` 依淨額正負顯示「+」或「−」，不固定標示為支出。
此時現金流趨勢不畫該月支出柱（不以絕對值畫成支出），分類圖表沒有可畫的分類時說明退費已自支出總額扣除，不顯示「沒有支出活動」。
總覽月份收支與活動頁採用相同規則。

手機點分類圖表開啟的分類快篩卡沿用分類圖表的口徑：總額、近 6 個月長條與當月清單都扣除退費，
清單金額加總等於扇形金額；正負號同樣以 `flowAmountSign` 依淨額顯示，淨支出為負的月份長條高度以 0 計。

### 手動記錄的現金

手動記錄的現金收支（`ActivityItem.manual`）沿用銀行交易的顯示與統計。活動頁只在目前載入的月份有手動記錄時顯示「手動」來源分頁，
搜尋的來源選單固定提供；明細的「活動設定」可刪除手動記錄（需再按一次確認），刪除後重新載入銀行、總覽與淨值快取。
網頁版不提供新增或編輯，這兩者由 AI 助理透過 MCP 完成。

## 資產

### 信用卡負債與匯率提示

總覽與資產頁按信用卡餘額的正負號計算淨負債：負餘額是欠款，正餘額是溢繳，
不得將兩者取絕對值後都扣除。淨溢繳時顯示「信用卡溢繳餘額」並計入淨資產，
單一卡片的溢繳餘額保留正號並標示無需繳款。
信用卡餘額未知時顯示「剩餘應繳金額未取得」；最近帳單明確未繳清時顯示「帳單待繳」與繳款期限，
不僅顯示期限，也不將缺少的繳款狀態當成已繳。資產頁卡片右側維持總欠款，與信用卡負債加總一致；
帳單有提供金額時，副標改為「本期待繳」與帳單金額扣除已繳金額後的餘額，算法與繳款提醒相同。

總覽與資產清冊的缺少匯率提示依原始金額判斷，只有實際為 0 才略過。
外幣金額顯示保留原始小數，換算與總額計算也保留原始精度。

### 帳戶計數與合併

資產頁機構列表與明細的信用卡計數是信用卡帳戶數，同一帳戶的不同幣別只算一個；明細也合併成一張卡，共用卡名，
下方縮排依幣別（台幣優先）分列應繳金額、繳款狀態與扣款帳戶。
存款帳戶數（總覽與資產頁的「銀行與現金」、機構列表與明細）同樣以實體帳戶計算，與銀行一致：同一來源、末四碼相同的幣別子帳戶只算一個，
末四碼相同但幣別重複時視為不同帳戶，定存與沒有末四碼的帳戶各自計算。機構明細依同一分組合併成一個帳戶，帳戶下方縮排逐列列出幣別與原幣餘額；
只有外幣時標示「外幣帳戶」，含台幣時標示「多幣別帳戶」，餘額為 0 的幣別以淡色顯示。分組與計數規則集中在 `data/bank/account-groups.ts`。
帳戶的 `transactionsUnavailableReason` 為 `no_permission` 時，在帳戶說明下方提示「只同步餘額」與申請查詢權限的方式；多幣別帳戶只有部分幣別受限時標示幣別。

### 扣款帳戶選單

資產頁的機構明細在每張信用卡與每筆貸款下提供「扣款帳戶」選單（`PaymentAccountSelect`）：
自動選項在銀行提供且唯一對應帳戶時標示為「銀行約定：<帳戶>」，銀行未提供時以「自動：<帳戶>」顯示同銀行唯一同幣別帳戶推測的帳戶，或說明未約定、找不到對應帳戶、無法判斷；
「不指定」與各存款帳戶為手動設定，選回「自動」即移除手動設定。選項只列同幣別或台幣、可扣款的帳戶，與 Worker 驗證相同；外幣款項的選項附註幣別；
選項依銀行分組，同一資料來源（同銀行）排第一，他行帳戶顯示完整銀行名稱；選單以單行文字樣式放在卡片說明下方，不另占整列。

### 投資與加密貨幣持倉

持倉的市值、成本與未實現損益以原幣顯示，有正數成本與未實現損益時另附報酬率百分比，缺值顯示「—」。市值已反映損益，計算資產時只計一次。美股與加密貨幣數量最多顯示 8 位小數，美元金額顯示 2 位，計算保留原始精度。`empty` 與 `empty:*` 表示有效的零庫存快照，持倉清單略過這些列。

加密貨幣（`assetType` 為 `crypto`，以 `isCryptoPosition` 判斷）與集保等證券投資是兩個獨立大類：
總覽資產配置、資產頁上方摘要與資產清冊都分成「投資」與「加密貨幣」，與淨資產走勢一致；沒有加密貨幣持倉時不顯示加密貨幣。
總資產與淨資產仍包含兩者。

持倉清單使用 `features/assets/components/InvestmentHoldings.svelte`，排序與分組規則在
`data/investments/holding-groups.ts`（含 colocated 測試，總覽頁也共用持倉筆數）。「投資」面板不分組，
所有證券持倉平鋪成單一清單；「加密貨幣」面板依 `connectorId` 分交易所，交易所依台幣小計由大到小排列，
各區段標題顯示交易所名稱與小計，一律展開。類型（STOCK、ETF、FUND、加密貨幣幣種、Binance 合約）放在每筆的副標。
持倉依換算後的台幣市值由大到小排序，沒有市值的持倉顯示「無法估值」，缺少匯率的持倉顯示原幣金額，兩者都不計入小計並排在最後；台幣估值絕對值低於
NT$10（`INVESTMENT_DUST_THRESHOLD_TWD`，與後端加密貨幣同步共用）的持倉不列出，但計入小計並提示筆數。加密貨幣「無持倉」零值列（`sourceId` 為 `shared/investments.ts` 的 `EMPTY_INVESTMENT_SOURCE_ID`）不列出，
交易所顯示「目前沒有持倉」；只有零值列時仍顯示加密貨幣大類。總覽與資產頁的持倉筆數都以 `listedHoldingCount` 計算，只算實際列出的持倉。小計為負（例如 MAX 借款大於資產）時以警示色顯示。

交易紀錄由集保 e 存摺與永豐證券提供，只出現在「投資」面板；同一筆成交兩邊都有時只列永豐（由後端查詢隱藏集保那筆，前端不處理）；證券持倉都賣出但仍有交易紀錄時，仍顯示「投資」入口。「加密貨幣」面板只有持倉。每列副標列出買賣別、日期、股數與成交價（來源有提供的才列；集保以 `1` 占位的價格不是成交價，不顯示也不拿來算金額），右側為金額，沒有金額的來源（集保）顯示「金額未提供」；賣出另在金額下方顯示已實現損益（`tradeRealizedPnl`，正值綠、負值紅）。賣出但來源沒有損益（沒有完整買進成本或尚未結算）顯示「損益未提供」，不當成 0；買進沒有已實現損益，不顯示這一行。

`/api/investments` 每頁最多 100 筆，`investmentsQuery` 以 `ApiClient.getAllPages` 依 `X-Has-More`／`X-Next-Cursor` 取完所有頁，避免持倉超過一頁時少算市值。

## 設定

設定總覽右欄第一張與手機「更多」頁的同步狀態下方是 AI 自動分類卡片（`AiClassificationCard`）：未啟用時以醒目樣式提供開啟按鈕，與分類頁的 `AiClassificationPanel` 共用 `AiClassificationConfirmDialog` 的啟用說明；啟用後改為一般卡片，顯示分類筆數並連到分類頁。

### 資料來源

資料來源頁只列出已設定的來源：依 `getSyncSourceStatus` 分成「需要處理」與「已連接」（含等待首次同步），
各組維持 catalog 順序；分組規則集中在 `features/settings/model/sources.ts`。
來源的副標題是由 catalog `capabilities` 產生的支援範圍標籤（例如「存款・信用卡・貸款」），不另維護手寫說明；
交易明細、餘額快照與淨值歷史為共有資料，不列標籤。
尚未設定的來源只出現在「新增資料來源」選擇器（`AddSourceDialog`），依發票與證券、銀行、加密貨幣分組並可搜尋；
選擇後沿用 `ConnectorPanel` 的設定流程，首次儲存設定後才移入已連接清單。
桌面版為左側清單、右側詳情；手機版點選來源後以詳情取代清單，並提供返回清單的按鈕。選取來源時網址更新為 `#/data-sources/<connectorId>`，重新整理會保留目前來源。
設定總覽與手機「更多」頁不列出全部來源，只顯示需要處理的來源與已連接數量。

#### 永豐證券首次連線

使用者在資料來源面板按「連線並同步」後，依序儲存憑證、驗證新理財網與豐存股。兩個平台都完成驗證才開始同步。已有有效連線時可直接同步。

寄送或提交 OTP、同意憑證條款，都需要使用者操作。重新整理頁面只會恢復進度，使用者按下按鈕後才會繼續驗證或啟動同步。驗證逾時需重新開始，無法辨識步驟時可重新檢查狀態或取消。

### 同步狀態與排程

所有來源的 `ConnectorPanel` 在首次成功同步前提示會自動開啟排程；之後手動關閉的設定會保留。

銀行同步失敗時，來源詳情保留錯誤原因與手動驗證入口，提供銀行官方公告連結供使用者自行查閱，不額外查詢公告。

中信的 `CtbcVerification` 子元件使用設定 API 的驗證方式與到期時間顯示 App 核准或
四位 Email OTP，手動呼叫同一 `/api/connectors/ctbc/sync` 接續驗證。
等待期間停用一般同步按鈕，不自動輪詢銀行或重送 OTP；到期後由使用者按「重新開始驗證」。
介面明確說明核准適用當次登入，目前未支援網銀信任瀏覽器，後續同步仍可能需要核准。
驗證後刷新設定、同步工作與金融資料；帳密儲存後重設本機驗證提示。

預設排程與來源自訂排程的每週執行日共用 `WeekdayPicker`，可複選並至少保留一天，
所有勾選星期共用同一個開始時間（Asia/Taipei）。前端使用 API 已正規化的
`preferredWeekdays` 陣列；排程摘要以週一至週日的順序顯示所有勾選日。

預設同步排程在變更後自動儲存，連續修改會合併送出；時間選擇器關閉後才儲存完整時間。
儲存期間保留新的修改並依序送出，離開頁面時送出尚未儲存的變更；若時間選擇器仍開啟，
沿用開啟前最後完成的時間選擇，並保留其他排程欄位的修改。畫面顯示儲存中／已儲存，
失敗時保留選擇並提供重試；成功後更新共用排程快取與同步工作資料，僅影響跟隨預設的來源。
Demo 模式與排程資料尚未載入時停用編輯。

`ConnectorPanel` 依 `GET /api/sync-jobs` 的 `running` 與 `phase` 追蹤電子發票／集保 active run，不能只依 connector lock 到期判定完成。API 同時提供 run ID、最近狀態更新時間與最短重試等待秒數；一般同步的狀態時間可能包含 heartbeat，不能當成金融資料更新時間。
`phase = stalled` 時保留 polling，顯示停滯提示與「重試同步」，補送既有 run 的 continuation；集保保留原 run 的 scope。有效 lease 下的工作仍禁止重複同步，重試排入 Queue 後須等待 lifecycle 完成才顯示成功。

一般銀行不帶輸入的手動同步回傳 202 後在背景執行，離開或重新整理頁面不影響同步。
`syncJobsQuery` 在任一來源 `running` 時每 3 秒重新查詢，全部閒置即停止。狀態列以一行顯示
`phase` 對應的階段（排隊中、正在登入、正在取得資料、正在儲存結果）或最近結果，瀏覽器銀行另附登入
保存狀態；自動同步開關以「開啟／關閉自動同步」按鈕表示。來源執行中
（含排隊、排程與其他手動同步）時停用該來源的同步與人工驗證按鈕，並顯示「排隊中…」、
「同步中…」或「排程同步中…」。`ConnectorPanel` 記住本頁送出的背景 run ID，等
`manualRun` 結案後沿用同步請求的成功／錯誤處理；失敗時以 `manualRun.errorCode` 建立
`ApiRequestError`，接續人工驗證碼、兆豐簡訊 OTP、國泰／中信驗證與集保 OTP 等既有流程。
回到頁面時若最近結果為 `needs_user_action` 且 `lastErrorCode` 可接續（人工驗證碼、
三分鐘內的兆豐 OTP、集保 OTP），顯示「處理」提示。首次同步成功後開啟排程由後端處理，
前端不另外送出排程更新。帶驗證碼或 OTP 的接續請求仍在 request 內完成；請求被中斷時改以
輪詢 sync job 判斷結果。集保首次連線排入背景後，等 Queue 初始化結果決定進入 OTP 步驟或完成。

### 匯率設定

匯率清單保留 USD、JPY、EUR，並合併銀行／信用卡帳戶、目前投資持倉與手動資產的其他幣別。
清單由 `GET /api/exchange-rates/currencies` 提供，與更新流程共用 `shared/exchange-rates.ts` 的幣別選取規則；
排除 TWD、NAN 等非有效貨幣代碼，去重並略過實際金額為 0 的資產，不以四捨五入後的金額判斷。
尚無匯率時顯示「尚未取得」，
按「更新」後同步取得來源支援的持有幣別。未提供的幣別繼續顯示「尚未取得」，已有匯率則保留原值。

### AI 助理（MCP）

桌面「設定 → AI 助理」與手機「更多 → AI 助理（MCP）」皆開啟 `#/ai-assistant`。第一張卡片只顯示 MCP 是否可以使用，尚未啟用或無法確認時列出 Managed OAuth 的啟用步驟；其後是「連接 AI 助理」、範例問題與隱私說明，端點網址以 `location.origin` 組出並帶入提示詞與步驟。
Codex、Claude Code 與「其他」提供設定提示詞：貼給能執行指令的 AI 助理，由它新增伺服器、引導瀏覽器授權並呼叫 `whoami` 確認，頁面只列出使用者仍需親自處理的事；「其他」另附助理無法自行修改設定時的手動步驟。ChatGPT 必須在其網頁介面新增並把回呼網址加入 Access，因此只列手動步驟。
啟用步驟、提示詞、手動步驟、截圖、範例問題與疑難排解集中於 `features/settings/model/mcp.ts`，內容須與 `docs/006-mcp.md` 一致，調整任一處時同步更新另一處。
啟用步驟與 ChatGPT、「其他」加回呼網址的步驟附上 Cloudflare Applications 列表的深層連結（`CLOUDFLARE_ACCESS_APPS_URL`，`/one/access-controls/apps`）；路徑取自目前主控台的網址，Cloudflare 官方文件仍使用的 `/one/access/apps` 已找不到頁面，主控台改版時需重新確認。沒有 Application 的內部 ID，無法直接開到單一 Application。
說明盡量在 App 內呈現，不連到外部網站：設定截圖由根目錄 `images/` 匯入，與 006 文件共用同一批檔案，收合在對應步驟下方，展開後才下載，點擊可開啟原尺寸；常見連線問題收在「連線失敗時」；撤銷授權寫在隱私說明。只有 Demo 模式無法在 App 內設定，才連到上游文件。

Managed OAuth 檢查位於 `features/settings/model/mcp-auth.ts`：以 `credentials: "omit"`、`redirect: "manual"` 對 `/mcp` 送出 POST，模擬尚未登入的 AI 助理，與文件的 `curl` 檢查相同。
收到 `opaqueredirect`（Access 轉址到登入頁）表示未開啟；`401` 表示已開啟，但 body 為 Worker 自己的 `UNAUTHORIZED` 時代表請求沒有經過 Access；本機主機名稱的其他回應視為本機開發模式；其餘回應與網路錯誤顯示無法確認。
查詢不快取並在視窗重新取得焦點時重新檢查，方便使用者在另一個分頁改完 Access 設定後回來確認；Demo 模式不送出檢查。

Demo 模式不開放 MCP，頁面只顯示說明。`CopyField` 寫入剪貼簿失敗時提示手動複製，文字可點選全選；等寬指令只在空白處換行，過長的網址才在內部斷行。
Vite 開發伺服器將 `/mcp` 轉到本機 Worker，讓頁面顯示的網址可直接連線。

### 外觀主題

主題由 `<html data-theme="light|dark">` 決定，`dark:` variant 也以它為準。偏好（跟隨系統、淺色、深色）存在本機 `localStorage`，
規則集中於 `shared/theme/theme.ts`；`index.html` 的 inline script 以相同規則在 app 載入前套用主題與 `theme-color`，修改時兩處需一致。
桌面「設定 → 關於」與手機「更多 → 關於」提供「外觀」選項。

- `styles.css` 的深色主題只覆寫色票變數（`ink`、`paper`、`moss`、`coral`、`steel`、`inverse` 與 shadcn 變數），元件不需逐一加 `dark:`。
- `steel`、`coral` 用於文字與圖表，搭配白字的實色背景使用 `bg-steel-solid`、`bg-coral-solid`。資產走勢與圖例共用色票，深色模式透過 `--chart-*` 調整各系列。
- `ink` 在深色主題是淺色字：文字、邊框與淡色底（`text-ink`、`border-ink/10`、`bg-ink/5`）可直接使用；深色底＋白字的區塊（側欄、主要按鈕、提示、遮罩）使用 `bg-inverse`。
- 卡片等表面使用 `bg-card`，不要用 `bg-white`；提醒色沿用 `amber`、`emerald` 既有色階，深色主題已在 `styles.css` 反向對應，新增其他色階時要一併補上。

### 關於與更新紀錄

「更新紀錄」入口位於桌面側欄底部、窄版桌面的上方導覽列，以及手機的「更多」頁。平時顯示目前版號，有較新版時以強調色顯示新版版號；手機版會在底部導覽的「更多」加上紅點，並在首頁顯示可直接開啟更新紀錄的新版提示。手動關閉提示後，瀏覽器會以 localStorage 記住該版號，直到有下一版才再次提示。「更多」的紅點會保留到更新完成。點選入口會開啟對話框，桌面置中，手機面板貼齊底部、高度接近全螢幕。每次開啟先列出最近 5 版，預設展開最新版，並標示目前版本與可用新版。點選「顯示更早版本」可再列出 5 版，各版本可獨立展開。底部的「GitHub Star」與「隨喜贊助」連結會在新分頁開啟專案儲存庫與贊助頁。

有新版時，對話框依 `__BUILD_INFO__.updateMethod` 顯示更新方式。`cloudflare`（重新部署即取得最新版本）顯示 Retry build 步驟與「前往 Cloudflare 更新」連結；Worker 沒有啟動 build 的權限，網站內無法直接更新。更新連結優先開啟本次 Build Details，滿 90 天或缺少 build UUID 時改開建置歷史。Worker 名稱取自建置環境或 `workers.dev` 網址；無法辨識時開啟 Workers & Pages 列表。`repository`（由部署 repository 管理版本）只提示從 GitHub 更新；本機建置不顯示。

`data/releases/queries.ts` 匯入根目錄的 `releases.json` 作為隨組建提供的紀錄。所有入口共用同一份 TanStack Query 結果，查詢有效期為六小時。每次啟動 App 或開啟更新紀錄對話框時，即使快取仍在有效期內，也會先顯示現有紀錄並在背景重新查詢上游。請求使用 `cache: "no-cache"`，要求瀏覽器重新驗證 HTTP 快取。清單依版號數字由新到舊排序，每個版號只列一次，同版號優先採用上游摘要。離線或查詢失敗時仍可閱讀隨組建提供的紀錄與已還原的上游紀錄。

前端建置時由 `apps/web/vite.config.ts` 一併輸出 `version.json`（含該次建置的 `builtAt`），並透過 `apps/web/public/_headers` 設定 `/`、`/index.html`、`/sw.js` 的 `Cache-Control: no-cache` 與 `/version.json` 的 `Cache-Control: no-store`。正式建置在啟動、切回前景（`visibilitychange`）、重新取得焦點、bfcache 恢復與切頁（含瀏覽器上下頁）時（具 15 秒節流），由 `app/version-reload.ts` 比對伺服器端 `/version.json` 與本地 `__BUILD_INFO__.builtAt`；偵測到伺服器已部署新版本時自動重載，避免手機 PWA 長駐舊版 JS。正在輸入表單、有尚未儲存的草稿、搜尋或進行中的人工驗證（`data-block-auto-reload`）、送出請求或開啟操作型對話框時會先暫緩，並於閒置輪詢或切頁時自動補重載（更新紀錄對話框標記 `data-allow-auto-reload` 不阻擋重載），同時以 `sessionStorage` 記錄目標版本與冷卻期以防無限重整迴圈。

桌面「設定 → 關於」與手機「更多 → 關於」皆開啟 `#/about`，直接顯示目前版本、上游 Commit 前七碼、分支與台灣組建時間（`Asia/Taipei`，UTC+8）。Vite 注入 `__BUILD_INFO__`，型別宣告位於 `src/vite-env.d.ts`。複製診斷資訊時包含版號、來源專案與完整上游 SHA。剪貼簿寫入失敗時提供唯讀文字框。
資訊來源與本機開發時間的定義見部署文件。

## PWA 與離線體驗

- **本地查詢持久化（`app/query-persistence.ts`）**：透過 IndexedDB 持久化白名單內的唯讀金融查詢快取（排除 `connector-settings`、`connector-data-summary`、`mcp-auth-status` 與 `runtime`），最長保留 7 天。啟動時先以舊時間戳還原資料以達 0ms 呈現並於背景重新驗證；若 `/api/runtime` 回傳的 `demoMode` 與快取來源不符，會自動清除舊模式快取。TanStack Query 啟動時預設視為在線，離線冷啟動或工作階段過期時背景重抓會失敗但保留上次資料，因此總覽、資產與活動頁以 `shared/api/query-state.ts` 的 `isFailedWithoutData` 判斷，只有查詢失敗且沒有任何資料時才顯示載入失敗。`App.svelte` 透過 Svelte Query 的 `isRestoring` context 在快取還原完成前暫停查詢（最多等 3 秒），避免離線冷啟動時 API 先失敗而閃現錯誤頁。Svelte Query 預設只在元件讀過的欄位變動時更新結果，條件式讀取會讓畫面停在舊狀態，因此 `app/query-client.ts` 預設 `notifyOnChangeProps: "all"`，逾時後才還原的快取也能立即反映到頁面。
- **App Shell 快取（`public/sw.js`）**：Service Worker 除 Web Push 外亦快取靜態殼層；導覽 HTML 採 Network First 並於離線時回退快取（僅快取未轉址的 `text/html` 回應，避免快取 Cloudflare Access 登入頁），`/assets/*` 雜湊資源採 Cache First 並限制上限，`/api/*`、`/mcp`、`/version.json` 與 `/sw.js` 不經快取。
- **Access 工作階段過期恢復（`shared/api/client.ts`、`app/App.svelte`）**：API 請求使用 `redirect: "manual"`，偵測 `opaqueredirect`、3xx 轉址、`401 UNAUTHORIZED` 或 Cloudflare Access 登入 HTML 時標記工作階段過期並顯示重新登入提示橫幅；後續請求恢復正常時自動隱藏。
- **分頁預載、捲動保留與下拉更新（`app/App.svelte`、`shared/actions/pull-to-refresh.ts`）**：首頁掛載後於瀏覽器空閒或觸碰導覽列時預載其餘分頁 chunk 並快取已載入模組，避免切換分頁時出現載入閃爍；切換主要分頁保留各自捲動位置，重複點擊目前分頁時平滑捲回頂端；Standalone 模式下支援頂端浮層式下拉重整（避開左緣返回與圖表區域），重新整理目前作用中的查詢與版本檢查。
- **安全區、啟動圖、Manifest 與紅點（`index.html`、`public/site.webmanifest`、`app/app-badge.ts`、`shared/pwa/badge.ts`）**：啟用 `viewport-fit=cover` 並以 `env(safe-area-inset-*)` 對齊頁首與底部導覽列；淺色 `theme-color` 與 `--color-paper`（`#f7f7f2`）統一，並提供深淺色 iOS 啟動圖（`public/splash/`）、Android `maskable` icon 與長按捷徑（`shortcuts`）。App Icon 紅點（Badging API）監聽既有查詢快取計算「待處理同步數＋3 天內待繳提醒數」，不額外發送 API 請求，Demo 模式自動清除。Standalone 模式下對導覽列、頁首與按鈕停用系統誤選與長按連結預覽，保留正文與輸入框可正常複製。
- **加入主畫面安裝引導（`shared/pwa/install.ts`、`shared/pwa/install-state.svelte.ts`、`shared/pwa/InstallGuideDialog.svelte`）**：只在手機與平板（含 iPadOS 與 Android 平板）且尚未以 Standalone 模式開啟時顯示，桌面瀏覽器不顯示。非 Demo 模式於總覽頁頂端顯示可關閉的輕量引導卡（關閉後永久不再自動顯示），並於手機「更多」、設定「關於」及通知設定的 iOS 主畫面提示提供常駐入口；Android 有攔截到 `beforeinstallprompt` 時提供一鍵原生安裝，iOS Safari 顯示分享→加入主畫面步驟，iOS 第三方／App 內建瀏覽器提示改以 Safari 開啟並附複製網址按鈕。
