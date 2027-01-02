# Database Schema

> 此文件由 `npm run db:schema:docs` 自動產生，請勿直接編輯。
>
> Schema 來源是套用 `apps/worker/migrations/*.sql` 後的隔離 local D1；不包含任何正式環境資料。
> Wrangler 管理的 `d1_migrations` metadata table 刻意省略。
> Table 與欄位的業務語意來自 `apps/worker/schema-metadata.json`。

## 目錄

- Tables：44
- Explicit indexes：57
- Other objects：33
- Migrations：96

## Tables

| Table | 用途 | Columns | Foreign keys | Indexes |
| --- | --- | ---: | ---: | ---: |
| [`ai_classification_settings`](#ai_classification_settings) | AI 自動分類的單列設定、掃描進度與每日呼叫用量。 | 19 | 0 | 0 |
| [`ai_classifications`](#ai_classifications) | AI 對單筆銀行交易的分類判斷結果。 | 8 | 1 | 1 |
| [`ai_recurring_merchants`](#ai_recurring_merchants) | AI 對定期扣款商家的判斷結果，每個商家只判斷一次。 | 5 | 0 | 0 |
| [`bank_account_payment_accounts`](#bank_account_payment_accounts) | 使用者手動指定的信用卡或貸款扣款帳戶，優先於銀行提供的自動扣繳帳戶。 | 4 | 0 | 0 |
| [`bank_accounts`](#bank_accounts) | 各銀行與信用卡連接器同步回來的帳戶主檔；同一個實體帳戶可能同時存在多個來源記錄。 | 24 | 1 | 1 |
| [`bank_balance_snapshots`](#bank_balance_snapshots) | 帳戶在特定時間點的餘額快照，供資產總值與歷史圖表計算。 | 19 | 1 | 2 |
| [`bank_result_dirty_days`](#bank_result_dirty_days) | 單筆分類、AI 判斷或計算偏好異動的交易日，只重算其前後範圍，發布後清空。 | 1 | 0 | 0 |
| [`bank_result_state`](#bank_result_state) | 銀行交易分類與配對共用的發布狀態。 | 4 | 0 | 0 |
| [`bank_transaction_matches`](#bank_transaction_matches) | 自動配對的交易或帳單依據，每組關聯只記一個方向。 | 4 | 3 | 2 |
| [`bank_transaction_preferences`](#bank_transaction_preferences) | 使用者對銀行交易的個別偏好：是否排除計算，以及交易備註。 | 5 | 1 | 1 |
| [`bank_transaction_results`](#bank_transaction_results) | 可由交易、配對與設定重建的最終分類與計算結果。 | 8 | 3 | 0 |
| [`bank_transactions`](#bank_transactions) | 銀行帳戶、信用卡與其他存款型連接器同步回來的交易明細。 | 19 | 3 | 9 |
| [`classification_categories`](#classification_categories) | 交易與發票使用的分類字典，包含系統預設分類與使用者分類。 | 6 | 0 | 1 |
| [`classification_overrides`](#classification_overrides) | 使用者對單筆目標資料指定的分類覆寫。 | 6 | 1 | 1 |
| [`classification_rules`](#classification_rules) | 以文字條件自動判斷交易或其他資料分類的規則。 | 14 | 1 | 2 |
| [`connector_settings`](#connector_settings) | 每個外部金融資料連接器的認證設定、公開設定與同步游標。 | 7 | 0 | 0 |
| [`credit_card_bills`](#credit_card_bills) | 信用卡依帳單週期整理的帳單主檔。 | 15 | 1 | 2 |
| [`einvoice_sync_run_items`](#einvoice_sync_run_items) | 電子發票持久化同步中，每張發票的明細擷取工作與待寫入資料。 | 17 | 1 | 1 |
| [`einvoice_sync_runs`](#einvoice_sync_runs) | 電子發票跨 Queue invocation 執行的持久化同步記錄。 | 21 | 2 | 2 |
| [`exchange_rates`](#exchange_rates) | 將外幣換算為新台幣時使用的最新匯率。 | 3 | 0 | 0 |
| [`investment_positions`](#investment_positions) | 投資帳戶在特定日期的持倉、成本、損益與資產市值快照。 | 19 | 0 | 6 |
| [`investment_transactions`](#investment_transactions) | 投資帳戶的買賣、配息或其他證券交易明細。 | 23 | 0 | 3 |
| [`invoice_line_items`](#invoice_line_items) | 電子發票底下的商品或服務明細。 | 13 | 1 | 2 |
| [`invoice_matching_rules`](#invoice_matching_rules) | 使用者在手動配對時建立的部分金額發票配對規則。 | 3 | 0 | 0 |
| [`invoice_transaction_preferences`](#invoice_transaction_preferences) | 使用者對電子發票與銀行交易是否關聯的決策。 | 5 | 2 | 3 |
| [`invoices`](#invoices) | 電子發票的抬頭與總額主檔。 | 11 | 0 | 3 |
| [`manual_assets`](#manual_assets) | 使用者手動登錄、無法由銀行或投資連接器同步的資產。 | 6 | 0 | 0 |
| [`manual_recurring_expenses`](#manual_recurring_expenses) | 手動建立的定期支出預估，不產生交易。 | 9 | 2 | 1 |
| [`manual_sync_runs`](#manual_sync_runs) | 使用者按下同步後交由 Queue consumer 執行的背景手動同步，讓前端離開或重新整理不影響同步。 | 11 | 0 | 2 |
| [`net_worth_history`](#net_worth_history) | 按日期保存的淨資產或資產類別歷史數值，用於圖表與歷史查詢。 | 6 | 0 | 2 |
| [`notification_preferences`](#notification_preferences) | 此單一部署的同步推播偏好設定。 | 6 | 0 | 0 |
| [`push_subscriptions`](#push_subscriptions) | 瀏覽器 Web Push 裝置訂閱資料。 | 6 | 0 | 0 |
| [`recurring_expense_preferences`](#recurring_expense_preferences) | 定期支出的自訂名稱及追蹤決定。 | 8 | 3 | 1 |
| [`recurring_expense_snapshot`](#recurring_expense_snapshot) | 全站近十二個月的定期支出辨識結果。 | 4 | 0 | 0 |
| [`scheduled_sync_batch_results`](#scheduled_sync_batch_results) | 預設排程同步批次中各工作的完成結果。 | 9 | 1 | 0 |
| [`scheduled_sync_batches`](#scheduled_sync_batches) | 各排程同步批次的狀態與同步前後資產、信用卡及貸款負債快照。 | 15 | 0 | 2 |
| [`sync_activity_changes`](#sync_activity_changes) | 與金融資料 promotion 同一 transaction 保存的新增紀錄與入帳事件。 | 5 | 1 | 0 |
| [`sync_activity_details`](#sync_activity_details) | 報告完成時沿用活動配對規則產生的活動展示快照。 | 3 | 1 | 0 |
| [`sync_activity_runs`](#sync_activity_runs) | 同步執行與排程報告的明確關聯，涵蓋原始同步及成功的手動補救。 | 7 | 1 | 1 |
| [`sync_jobs`](#sync_jobs) | 每個連接器與同步範圍的排程、鎖定狀態與最近執行結果。 | 22 | 0 | 1 |
| [`sync_schedule_settings`](#sync_schedule_settings) | 所有使用 inherit 模式之同步工作的全域預設排程。 | 7 | 0 | 0 |
| [`sync_write_staging`](#sync_write_staging) | 同步流程寫入正式資料表前的暫存資料。 | 5 | 0 | 1 |
| [`tdcc_sync_run_items`](#tdcc_sync_run_items) | 集保持久化同步中，依帳戶、任務與分頁拆分的工作及取得結果。 | 18 | 1 | 2 |
| [`tdcc_sync_runs`](#tdcc_sync_runs) | 集保 e 存摺跨 Queue invocation 執行的持久化同步記錄與接續狀態。 | 25 | 2 | 2 |

### `ai_classification_settings`

> 用途：AI 自動分類的單列設定、掃描進度與每日呼叫用量。
> 注意：id 固定為 default。scan_mode 不為 NULL 時表示有進行中的掃描，由 Queue 逐月處理並由 Cron 恢復。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 固定為 default 的單列識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `enabled` | 是否於同步後自動分類規則無法判斷的交易；0 表示停用，預設停用。 | INTEGER | NO | 0 | — | — |
| 3 | `enabled_at` | 最近一次啟用的時間；近期掃描只處理此時間之後寫入的交易，啟用前的紀錄由使用者回補時處理。 | TEXT | YES | — | — | — |
| 4 | `scan_mode` | 進行中的掃描類型：recent 為同步後的近期掃描，backfill 為使用者啟動的過往紀錄回補；NULL 表示沒有進行中的掃描。 | TEXT | YES | — | — | — |
| 5 | `scan_id` | 進行中掃描的識別碼；開始近期掃描或回補時產生，停用或清除結果時清空。掃描只在識別碼仍相符時寫入結果與進度。 | TEXT | YES | — | — | — |
| 6 | `scan_month` | 掃描目前處理的月份（YYYY-MM），由新到舊逐月處理。 | TEXT | YES | — | — | — |
| 7 | `scan_stop_month` | 掃描處理到的最舊月份（YYYY-MM，含）。 | TEXT | YES | — | — | — |
| 8 | `scan_watermark` | 近期掃描開始時擷取的交易與發票資料浮水印。 | TEXT | YES | — | — | — |
| 9 | `scanned_watermark` | 最近一次完成掃描時的資料浮水印；與目前浮水印不同時，Cron 會啟動近期掃描。 | TEXT | YES | — | — | — |
| 10 | `backfill_status` | 過往紀錄回補狀態：idle、running 或 completed。 | TEXT | NO | 'idle' | — | — |
| 11 | `backfill_classified_count` | 本次回補由 AI 分類的交易數。 | INTEGER | NO | 0 | — | — |
| 12 | `backfill_undetermined_count` | 本次回補 AI 無法判斷的交易數。 | INTEGER | NO | 0 | — | — |
| 13 | `backfill_started_at` | 本次回補開始的時間。 | TEXT | YES | — | — | — |
| 14 | `backfill_completed_at` | 本次回補完成的時間。 | TEXT | YES | — | — | — |
| 15 | `quota_day` | quota_used 計算的 UTC 日期（YYYY-MM-DD），與 Workers AI 每日免費額度的重置日一致。 | TEXT | YES | — | — | — |
| 16 | `quota_used` | quota_day 當日已發出的 AI 分類與定期扣款商家判斷次數；免費額度用完時補到每日上限。 | INTEGER | NO | 0 | — | — |
| 17 | `paused_until` | 因每日呼叫上限或 Workers AI 免費額度用完而暫停到的時間；NULL 表示未暫停。 | TEXT | YES | — | — | — |
| 18 | `updated_at` | 設定或掃描進度最後更新的時間。 | TEXT | NO | — | — | — |
| 19 | `merchant_watermark` | 最近一次完成定期扣款商家判斷時的交易浮水印；與目前不同時，Cron 會送出判斷訊息，不受 enabled 影響。 | TEXT | YES | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE ai_classification_settings (
  id TEXT NOT NULL PRIMARY KEY CHECK (id = 'default'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  enabled_at TEXT,
  scan_mode TEXT CHECK (scan_mode IS NULL OR scan_mode IN ('recent', 'backfill')),
  scan_id TEXT,
  scan_month TEXT,
  scan_stop_month TEXT,
  scan_watermark TEXT,
  scanned_watermark TEXT,
  backfill_status TEXT NOT NULL DEFAULT 'idle'
    CHECK (backfill_status IN ('idle', 'running', 'completed')),
  backfill_classified_count INTEGER NOT NULL DEFAULT 0,
  backfill_undetermined_count INTEGER NOT NULL DEFAULT 0,
  backfill_started_at TEXT,
  backfill_completed_at TEXT,
  quota_day TEXT,
  quota_used INTEGER NOT NULL DEFAULT 0,
  paused_until TEXT,
  updated_at TEXT NOT NULL
, merchant_watermark TEXT)
```

### `ai_classifications`

> 用途：AI 對單筆銀行交易的分類判斷結果。
> 注意：只套用於分類覆寫、規則、自動轉帳、沖銷與退費都無法判斷的交易。transaction_id 與 classification_overrides 相同，不設外鍵參照 bank_transactions。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `transaction_id` | 被分類的 bank_transactions 識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `category_id` | AI 判斷的 classification_categories 識別碼；最高機率低於門檻時為 NULL，表示無法判斷。 | TEXT | YES | — | — | — |
| 3 | `probability` | AI 對最高機率分類回傳的機率。 | REAL | NO | — | — | — |
| 4 | `input_hash` | 判斷時送出的交易摘要與配對發票內容的雜湊；內容改變時重新判斷。 | TEXT | NO | — | — | — |
| 5 | `model` | 執行判斷的 Workers AI 模型。 | TEXT | NO | — | — | — |
| 6 | `created_at` | 首次判斷的時間。 | TEXT | NO | — | — | — |
| 7 | `updated_at` | 最近一次判斷的時間。 | TEXT | NO | — | — | — |
| 8 | `excluded_from_calculation` | AI 高信心判斷存款負數交易為信用卡繳款時設為 1，於收支統計排除計算。 | INTEGER | NO | 0 | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `category_id` | `classification_categories` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_ai_classifications_category` | 否 | 否 | `category_id` | `CREATE INDEX idx_ai_classifications_category<br>  ON ai_classifications (category_id)` |

#### DDL

```sql
CREATE TABLE ai_classifications (
  transaction_id TEXT NOT NULL PRIMARY KEY,
  category_id TEXT REFERENCES classification_categories (id),
  probability REAL NOT NULL,
  input_hash TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, excluded_from_calculation INTEGER NOT NULL DEFAULT 0
  CHECK (excluded_from_calculation IN (0, 1)))
```

### `ai_recurring_merchants`

> 用途：AI 對定期扣款商家的判斷結果，每個商家只判斷一次。
> 注意：決定商家是否列入定期支出並提供顯示名稱；清除 AI 分類結果時保留。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `merchant` | 定期支出辨識使用的正規化商家名稱。 | TEXT | NO | — | 1 | — |
| 2 | `recurring` | 是否為定期支出；1 表示兩次規律扣款即可列入。 | INTEGER | NO | — | — | — |
| 3 | `name` | AI 提供的簡短顯示名稱；NULL 表示沿用原始交易摘要。 | TEXT | YES | — | — | — |
| 4 | `model` | 執行判斷的 Workers AI 模型。 | TEXT | NO | — | — | — |
| 5 | `created_at` | 判斷完成的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE ai_recurring_merchants (
  merchant TEXT NOT NULL PRIMARY KEY,
  recurring INTEGER NOT NULL CHECK (recurring IN (0, 1)),
  name TEXT,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL
)
```

### `bank_account_payment_accounts`

> 用途：使用者手動指定的信用卡或貸款扣款帳戶，優先於銀行提供的自動扣繳帳戶。
> 注意：兩個帳戶 ID 都不設 FK：帳戶被移除、合併或不再符合條件時視為未設定，改用銀行資料；不以 CASCADE 刪除使用者設定。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `account_id` | 信用卡或貸款帳戶的 bank_accounts.id。 | TEXT | NO | — | 1 | — |
| 2 | `payment_account_id` | 指定的扣款存款帳戶 bank_accounts.id；NULL 表示使用者明確選擇不指定。 | TEXT | YES | — | — | — |
| 3 | `created_at` | 首次手動設定的時間。 | TEXT | NO | — | — | — |
| 4 | `updated_at` | 手動設定最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE bank_account_payment_accounts (
  account_id TEXT NOT NULL PRIMARY KEY,
  payment_account_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

### `bank_accounts`

> 用途：各銀行與信用卡連接器同步回來的帳戶主檔；同一個實體帳戶可能同時存在多個來源記錄。
> 注意：canonical_account_id 為 NULL 的記錄是主要帳戶；有值的記錄是用於跨連接器對應的來源帳戶。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 系統內部使用的穩定帳戶識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 建立此記錄的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `source_id` | 外部銀行或連接器提供的帳戶識別碼。 | TEXT | NO | — | — | — |
| 4 | `institution_name` | 銀行、發卡機構或金融機構名稱。 | TEXT | YES | — | — | — |
| 5 | `account_name` | 前端顯示用的帳戶名稱。 | TEXT | YES | — | — | — |
| 6 | `account_type` | 帳戶類型，例如 checking、savings、credit 或 loan。 | TEXT | YES | — | — | — |
| 7 | `currency` | 帳戶金額使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |
| 8 | `raw_payload` | 連接器回傳的原始或正規化 JSON，供除錯與重新解析使用。 | TEXT | YES | — | — | — |
| 9 | `created_at` | 此帳戶記錄首次寫入的時間。 | TEXT | NO | — | — | — |
| 10 | `updated_at` | 此帳戶記錄最後更新的時間。 | TEXT | NO | — | — | — |
| 11 | `bank_code` | 金融機構代碼，用於跨連接器辨識同一帳戶。 | TEXT | YES | — | — | — |
| 12 | `account_last4` | 帳號末四碼，用於顯示與帳戶比對。 | TEXT | YES | — | — | — |
| 13 | `canonical_account_id` | 指向同一實體的主要帳戶；NULL 表示此記錄本身就是主要帳戶。 | TEXT | YES | — | — | — |
| 14 | `credit_limit` | 信用卡或授信帳戶的額度；非授信帳戶通常為 NULL。 | INTEGER | YES | — | — | — |
| 15 | `opened_date` | 銀行提供的定存起息日；來源未提供時為 NULL。 | TEXT | YES | — | — | — |
| 16 | `maturity_date` | 銀行提供的定存到期日；不作為自動結清的判定條件。 | TEXT | YES | — | — | — |
| 17 | `inactive_at` | 同步確認帳戶停用的觀測時間（來源不再列出定存或貸款、幣別不明且餘額為 0，或已由合併後的銀行接手），不是銀行實際結清日；有效帳戶為 NULL。 | TEXT | YES | — | — | — |
| 18 | `loan_interest_rate` | 貸款年利率百分比；銀行未提供或無法解析時為 NULL。 | REAL | YES | — | — | — |
| 19 | `loan_category` | 貸款類別：housing（房屋貸款）、personal（信用貸款）或 other（其他貸款）。 | TEXT | YES | — | — | — |
| 20 | `autopay_status` | 銀行頁面揭露的自動扣繳狀態：enabled（已設定）或 none（未設定）；來源未提供時為 NULL。 | TEXT | YES | — | — | — |
| 21 | `autopay_bank_code` | 自動扣繳帳戶的金融機構代碼；銀行頁面未提供或無法辨識時為 NULL。 | TEXT | YES | — | — | — |
| 22 | `autopay_account_last4` | 自動扣繳帳戶的帳號末四碼；不保存完整帳號。 | TEXT | YES | — | — | — |
| 23 | `autopay_account_source_id` | 來源以完整帳號算出的自家存款帳戶 source_id，用於精準對應；只含雜湊，不含完整帳號。 | TEXT | YES | — | — | — |
| 24 | `transactions_unavailable_reason` | 帳戶沒有交易明細的原因：no_permission（網路銀行會員權限無法查詢此帳戶明細，只同步餘額）；有明細時為 NULL。每次同步重新寫入，權限恢復後自動清除。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `canonical_account_id` | `bank_accounts` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_bank_accounts_match` | 否 | 否 | `bank_code`, `account_last4`, `currency` | `CREATE INDEX idx_bank_accounts_match<br>  ON bank_accounts (bank_code, account_last4, currency)` |

#### DDL

```sql
CREATE TABLE "bank_accounts" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  institution_name TEXT,
  account_name TEXT,
  account_type TEXT CHECK (
    account_type IS NULL
    OR account_type IN ('checking', 'savings', 'credit', 'loan', 'settlement_cash', 'time_deposit', 'stored_value', 'unknown')
  ),
  currency TEXT NOT NULL DEFAULT 'TWD',
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  bank_code TEXT,
  account_last4 TEXT,
  canonical_account_id TEXT REFERENCES "bank_accounts" (id),
  credit_limit INTEGER, opened_date TEXT, maturity_date TEXT, inactive_at TEXT, loan_interest_rate REAL, loan_category TEXT
CHECK (
  loan_category IS NULL
  OR loan_category IN ('housing', 'personal', 'other')
), autopay_status TEXT
  CHECK (autopay_status IS NULL OR autopay_status IN ('enabled', 'none')), autopay_bank_code TEXT, autopay_account_last4 TEXT, autopay_account_source_id TEXT, transactions_unavailable_reason TEXT
  CHECK (
    transactions_unavailable_reason IS NULL
    OR transactions_unavailable_reason IN ('no_permission')
  ),
  UNIQUE (connector_id, source_id)
)
```

### `bank_balance_snapshots`

> 用途：帳戶在特定時間點的餘額快照，供資產總值與歷史圖表計算。
> 注意：同一帳戶可以有多個時間點的快照；查詢最新餘額時會依 as_of_at 與 updated_at 排序。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 餘額快照的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 產生此快照的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `account_id` | 所屬 bank_accounts 記錄的識別碼。 | TEXT | NO | — | — | — |
| 4 | `source_id` | 外部來源對此餘額或帳戶的識別碼。 | TEXT | NO | — | — | — |
| 5 | `balance` | 連接器回報的帳戶餘額。 | INTEGER | NO | — | — | — |
| 6 | `available_balance` | 可立即使用的餘額；部分金融機構不提供時為 NULL。 | INTEGER | YES | — | — | — |
| 7 | `currency` | 餘額使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |
| 8 | `as_of_at` | 餘額實際觀測或結算的時間。 | TEXT | NO | — | — | — |
| 9 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 10 | `created_at` | 此快照首次寫入的時間。 | TEXT | NO | — | — | — |
| 11 | `updated_at` | 此快照最後更新的時間。 | TEXT | NO | — | — | — |
| 12 | `statement_balance` | 信用卡帳單上的應繳金額。 | INTEGER | YES | — | — | — |
| 13 | `payment_due_date` | 信用卡帳單繳款期限。 | TEXT | YES | — | — | — |
| 14 | `no_payment_needed` | 是否標示為本期不需要繳款的旗標。 | INTEGER | YES | — | — | — |
| 15 | `statement_closing_date` | 信用卡帳單結帳日。 | TEXT | YES | — | — | — |
| 16 | `loan_payment_amount` | 貸款本期應繳金額；來源未提供時為 NULL。 | INTEGER | YES | — | — | — |
| 17 | `loan_payment_status` | 貸款扣款狀態，例如 scheduled 或 collection_incomplete。 | TEXT | YES | — | — | — |
| 18 | `loan_installments_paid` | 貸款已繳期數；來源未提供時為 NULL。 | INTEGER | YES | — | — | — |
| 19 | `loan_installments_total` | 貸款總期數；來源未提供時為 NULL。 | INTEGER | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `account_id` | `bank_accounts` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_bank_balance_snapshots_account_as_of` | 否 | 否 | `account_id`, `as_of_at` | `CREATE INDEX idx_bank_balance_snapshots_account_as_of<br>  ON bank_balance_snapshots (account_id, as_of_at)` |
| `idx_bank_balance_snapshots_as_of` | 否 | 否 | `as_of_at` | `CREATE INDEX idx_bank_balance_snapshots_as_of<br>  ON bank_balance_snapshots (as_of_at)` |

#### DDL

```sql
CREATE TABLE "bank_balance_snapshots" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES "bank_accounts" (id),
  source_id TEXT NOT NULL,
  balance INTEGER NOT NULL,
  available_balance INTEGER,
  currency TEXT NOT NULL DEFAULT 'TWD',
  as_of_at TEXT NOT NULL,
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  statement_balance INTEGER,
  payment_due_date TEXT,
  no_payment_needed INTEGER,
  statement_closing_date TEXT, loan_payment_amount INTEGER, loan_payment_status TEXT CHECK (loan_payment_status IS NULL OR loan_payment_status IN ('scheduled', 'collection_incomplete')), loan_installments_paid INTEGER, loan_installments_total INTEGER,
  UNIQUE (connector_id, account_id, source_id)
)
```

### `bank_result_dirty_days`

> 用途：單筆分類、AI 判斷或計算偏好異動的交易日，只重算其前後範圍，發布後清空。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `day` | 異動交易的來源日期，格式為 YYYY-MM-DD；與台北交易日的一日誤差由重算範圍涵蓋。 | TEXT | NO | — | 1 | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE bank_result_dirty_days (
  day TEXT NOT NULL PRIMARY KEY
)
```

### `bank_result_state`

> 用途：銀行交易分類與配對共用的發布狀態。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 固定為 1。 | INTEGER | YES | — | 1 | — |
| 2 | `revision` | 最新來源異動版號。 | INTEGER | NO | — | — | — |
| 3 | `published` | 已完整寫入的結果版號。 | INTEGER | NO | — | — | — |
| 4 | `dirty_from` | 最早異動日，空字串表示全部重算，發布後重設上界。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE bank_result_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  published INTEGER NOT NULL,
  dirty_from TEXT NOT NULL
)
```

### `bank_transaction_matches`

> 用途：自動配對的交易或帳單依據，每組關聯只記一個方向。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `transaction_id` | 配對的主要交易。 | TEXT | NO | — | 1 | — |
| 2 | `match_type` | 轉帳、退款、年費沖銷、卡費或同日退款沖銷。 | TEXT | NO | — | 2 | — |
| 3 | `peer_transaction_id` | 對應交易，與帳單擇一。 | TEXT | YES | — | — | — |
| 4 | `bill_id` | 以帳單辨識繳款時的對應帳單。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `bill_id` | `credit_card_bills` | `id` | NO ACTION | CASCADE |
| `peer_transaction_id` | `bank_transactions` | `id` | NO ACTION | CASCADE |
| `transaction_id` | `bank_transactions` | `id` | NO ACTION | CASCADE |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_bank_matches_bill` | 否 | 是 | `bill_id` | `CREATE INDEX idx_bank_matches_bill ON bank_transaction_matches(bill_id) WHERE bill_id IS NOT NULL` |
| `idx_bank_matches_peer` | 否 | 否 | `peer_transaction_id` | `CREATE INDEX idx_bank_matches_peer ON bank_transaction_matches(peer_transaction_id)` |

#### DDL

```sql
CREATE TABLE bank_transaction_matches (
  transaction_id TEXT NOT NULL REFERENCES bank_transactions(id) ON DELETE CASCADE,
  match_type TEXT NOT NULL CHECK (match_type IN ('transfer','refund','credit_offset','card_payment','refund_offset')),
  peer_transaction_id TEXT REFERENCES bank_transactions(id) ON DELETE CASCADE,
  bill_id TEXT REFERENCES credit_card_bills(id) ON DELETE CASCADE,
  PRIMARY KEY (transaction_id, match_type),
  CHECK (transaction_id <> peer_transaction_id),
  CHECK ((peer_transaction_id IS NULL) <> (bill_id IS NULL)),
  CHECK (bill_id IS NULL OR match_type = 'card_payment')
)
```

### `bank_transaction_preferences`

> 用途：使用者對銀行交易的個別偏好：是否排除計算，以及交易備註。
> 注意：沒有任何偏好的交易不會建立記錄；計算選擇與備註都清空時刪除整筆。 excluded_from_calculation 為 NULL 表示使用者沒有選擇計入或排除，只寫備註不改變預設計算。 transaction_id 以 FK 參照 bank_transactions；NO ACTION 禁止刪除仍有偏好引用的交易，合併時須先移轉偏好。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `transaction_id` | 套用偏好的 bank_transactions 記錄識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `excluded_from_calculation` | 是否將此交易排除於計算，0 表示納入、1 表示排除；NULL 表示沒有選擇，依預設規則計算。 | INTEGER | YES | — | — | — |
| 3 | `created_at` | 偏好首次建立的時間。 | TEXT | NO | — | — | — |
| 4 | `updated_at` | 偏好最後更新的時間。 | TEXT | NO | — | — | — |
| 5 | `note` | 使用者寫的交易備註，已去除前後空白；沒有備註時為 NULL。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `transaction_id` | `bank_transactions` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_bank_transaction_preferences_excluded` | 否 | 否 | `excluded_from_calculation` | `CREATE INDEX idx_bank_transaction_preferences_excluded<br>  ON bank_transaction_preferences (excluded_from_calculation)` |

#### DDL

```sql
CREATE TABLE "bank_transaction_preferences" (
  transaction_id TEXT NOT NULL PRIMARY KEY REFERENCES bank_transactions (id),
  excluded_from_calculation INTEGER CHECK (excluded_from_calculation IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  note TEXT CHECK (note IS NULL OR length(trim(note)) > 0)
)
```

### `bank_transaction_results`

> 用途：可由交易、配對與設定重建的最終分類與計算結果。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `transaction_id` | 原始交易。 | TEXT | NO | — | 1 | — |
| 2 | `category_id` | 最終分類。 | TEXT | NO | — | — | — |
| 3 | `classification_source` | 分類判斷來源。 | TEXT | NO | — | — | — |
| 4 | `classification_rule_id` | 命中的分類規則。 | TEXT | YES | — | — | — |
| 5 | `classification_excluded` | 分類本身的排除設定；NULL 表示未指定。 | INTEGER | YES | — | — | — |
| 6 | `is_refund` | 是否抵減消費。 | INTEGER | NO | — | — | — |
| 7 | `excluded_from_calculation` | 套用偏好後是否排除收支。 | INTEGER | NO | — | — | — |
| 8 | `stale_pending` | 是否為過期未入帳授權。 | INTEGER | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `classification_rule_id` | `classification_rules` | `id` | NO ACTION | SET NULL |
| `category_id` | `classification_categories` | `id` | NO ACTION | CASCADE |
| `transaction_id` | `bank_transactions` | `id` | NO ACTION | CASCADE |

#### Indexes

—

#### DDL

```sql
CREATE TABLE bank_transaction_results (
  transaction_id TEXT NOT NULL PRIMARY KEY REFERENCES bank_transactions(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES classification_categories(id) ON DELETE CASCADE,
  classification_source TEXT NOT NULL,
  classification_rule_id TEXT REFERENCES classification_rules(id) ON DELETE SET NULL,
  classification_excluded INTEGER,
  is_refund INTEGER NOT NULL,
  excluded_from_calculation INTEGER NOT NULL,
  stale_pending INTEGER NOT NULL
)
```

### `bank_transactions`

> 用途：銀行帳戶、信用卡與其他存款型連接器同步回來的交易明細。
> 注意：effective_date 統一有 posted_date 與 authorized_at 的交易排序；status 用來區分 pending 與 posted。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 交易的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 產生此交易的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `account_id` | 所屬 bank_accounts 記錄的識別碼。 | TEXT | NO | — | — | — |
| 4 | `source_id` | 外部來源系統提供的交易識別碼。 | TEXT | NO | — | — | — |
| 5 | `posted_date` | 交易正式入帳的日期或時間；尚未入帳時可能為 NULL。 | TEXT | YES | — | — | — |
| 6 | `authorized_at` | 交易授權或刷卡發生的時間。 | TEXT | YES | — | — | — |
| 7 | `amount` | 交易金額；正負方向依連接器正規化規則表示。 | INTEGER | NO | — | — | — |
| 8 | `currency` | 交易使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |
| 9 | `description` | 銀行或商店提供的交易說明。 | TEXT | YES | — | — | — |
| 10 | `counterparty` | 交易對手、商店或收付款方名稱。 | TEXT | YES | — | — | — |
| 11 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 12 | `created_at` | 交易首次寫入的時間。 | TEXT | NO | — | — | — |
| 13 | `updated_at` | 交易最後更新的時間。 | TEXT | NO | — | — | — |
| 14 | `effective_date` | 由 posted_date 優先、authorized_at 備援產生的查詢排序日期。 | TEXT | YES | — | — | virtual |
| 15 | `status` | 交易狀態，目前限制為 pending 或 posted。 | TEXT | NO | 'posted' | — | — |
| 16 | `transfer_peer_id` | 定存衍生活動所配對之活存交易的系統識別碼，供本金轉帳一對一配對；沒有明確配對時為 NULL。 以 NO ACTION FK 參照 bank_transactions.id，刪除被引用交易前須先移轉引用。 | TEXT | YES | — | — | — |
| 17 | `matched_transaction_id` | 授權對應的已入帳交易 ID，一對一；僅隱藏 pending 且已配對的交易，同 ID 入帳可指向自身。 以 NO ACTION FK 參照 bank_transactions.id，允許自我引用，不自動清空或級聯刪除。 | TEXT | YES | — | — | — |
| 18 | `card_last4` | 共用信用卡帳戶中實際刷卡的卡號末四碼，由 connector 正規化；只供顯示，不參與交易識別、配對或負債計算。無法確定時為 NULL。 | TEXT | YES | — | — | — |
| 19 | `card_name` | card_last4 能唯一對應到具名卡片時的卡名；末四碼重複、欄位矛盾或缺少卡名時為 NULL。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `matched_transaction_id` | `bank_transactions` | `id` | NO ACTION | NO ACTION |
| `transfer_peer_id` | `bank_transactions` | `id` | NO ACTION | NO ACTION |
| `account_id` | `bank_accounts` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_bank_results_pending` | 否 | 是 | `account_id` | `CREATE INDEX idx_bank_results_pending ON bank_transactions(account_id)<br>  WHERE status = 'pending' AND matched_transaction_id IS NULL` |
| `idx_bank_transactions_updated_at` | 否 | 否 | `updated_at` | `CREATE INDEX idx_bank_transactions_updated_at<br>  ON bank_transactions (updated_at)` |
| `idx_bank_transactions_transfer_peer` | 否 | 否 | `transfer_peer_id` | `CREATE INDEX idx_bank_transactions_transfer_peer ON bank_transactions (transfer_peer_id)` |
| `idx_bank_transactions_account_posted_date` | 否 | 否 | `account_id`, `posted_date` | `CREATE INDEX idx_bank_transactions_account_posted_date<br>  ON bank_transactions (account_id, posted_date)` |
| `idx_bank_transactions_posted_date` | 否 | 否 | `posted_date` | `CREATE INDEX idx_bank_transactions_posted_date<br>  ON bank_transactions (posted_date)` |
| `idx_bank_transactions_effective_updated` | 否 | 否 | `effective_date`, `updated_at`, `id` | `CREATE INDEX idx_bank_transactions_effective_updated<br>  ON bank_transactions (effective_date DESC, updated_at DESC, id DESC)` |
| `idx_bank_transactions_status` | 否 | 否 | `connector_id`, `account_id`, `status` | `CREATE INDEX idx_bank_transactions_status<br>  ON bank_transactions (connector_id, account_id, status)` |
| `idx_bank_transactions_transaction_day` | 否 | 否 | — | `CREATE INDEX idx_bank_transactions_transaction_day<br>  ON bank_transactions (<br>    CASE<br>      WHEN length(authorized_at) > 10<br>        THEN COALESCE(<br>          date(authorized_at, '+8 hours'),<br>          substr(authorized_at, 1, 10)<br>        )<br>      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10)<br>    END<br>  )` |
| `idx_bank_transactions_matched_transaction` | 是 | 是 | `matched_transaction_id` | `CREATE UNIQUE INDEX idx_bank_transactions_matched_transaction<br>  ON bank_transactions(matched_transaction_id)<br>  WHERE matched_transaction_id IS NOT NULL` |

#### DDL

```sql
CREATE TABLE "bank_transactions" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES "bank_accounts" (id),
  source_id TEXT NOT NULL,
  posted_date TEXT,
  authorized_at TEXT,
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'TWD',
  description TEXT,
  counterparty TEXT,
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  effective_date TEXT AS (COALESCE(posted_date, authorized_at, '')),
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('pending', 'posted')),
  transfer_peer_id TEXT REFERENCES "bank_transactions" (id),
  matched_transaction_id TEXT REFERENCES "bank_transactions" (id), card_last4 TEXT, card_name TEXT,
  UNIQUE (connector_id, account_id, source_id)
)
```

### `classification_categories`

> 用途：交易與發票使用的分類字典，包含系統預設分類與使用者分類。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 分類的穩定識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `label` | 前端顯示的分類名稱。 | TEXT | NO | — | — | — |
| 3 | `sort_order` | 分類在介面中的排序順序。 | INTEGER | NO | 0 | — | — |
| 4 | `is_system` | 是否為系統內建分類；1 表示不可視為一般使用者資料刪除。 | INTEGER | NO | 1 | — | — |
| 5 | `created_at` | 分類建立的時間。 | TEXT | NO | — | — | — |
| 6 | `updated_at` | 分類最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_classification_categories_label_nocase` | 是 | 否 | `label` | `CREATE UNIQUE INDEX idx_classification_categories_label_nocase<br>  ON classification_categories (label COLLATE NOCASE)` |

#### DDL

```sql
CREATE TABLE "classification_categories" (
  id TEXT NOT NULL PRIMARY KEY,
  label TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_system INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

### `classification_overrides`

> 用途：使用者對單筆目標資料指定的分類覆寫。
> 注意：同一個 target_type 與 target_id 只能有一個覆寫，優先於自動分類規則。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 覆寫記錄的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `target_type` | 被分類資料的類型，例如 bank_transaction。 | TEXT | NO | — | — | — |
| 3 | `target_id` | 被分類資料的識別碼。 | TEXT | NO | — | — | — |
| 4 | `category_id` | 指定的 classification_categories 識別碼。 | TEXT | NO | — | — | — |
| 5 | `created_at` | 覆寫建立的時間。 | TEXT | NO | — | — | — |
| 6 | `updated_at` | 覆寫最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `category_id` | `classification_categories` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_classification_overrides_category` | 否 | 否 | `category_id` | `CREATE INDEX idx_classification_overrides_category<br>  ON classification_overrides (category_id)` |

#### DDL

```sql
CREATE TABLE "classification_overrides" (
  id TEXT NOT NULL PRIMARY KEY,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES "classification_categories" (id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (target_type, target_id)
)
```

### `classification_rules`

> 用途：以文字條件自動判斷交易或其他資料分類的規則。
> 注意：規則依 enabled、target_type 與 priority 套用；system 規則由程式提供，user 規則可由使用者管理。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 規則的穩定識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `category_id` | 符合規則時套用的分類識別碼。 | TEXT | NO | — | — | — |
| 3 | `target_type` | 規則適用的資料類型；NULL 表示可套用於共用目標。 | TEXT | YES | — | — | — |
| 4 | `field` | 要比對的欄位或欄位集合，例如 any_text。 | TEXT | NO | — | — | — |
| 5 | `operator` | 比對運算子，例如 regex。 | TEXT | NO | — | — | — |
| 6 | `pattern` | 運算子使用的比對模式或關鍵字。 | TEXT | NO | — | — | — |
| 7 | `priority` | 規則套用的優先序。 | INTEGER | NO | 100 | — | — |
| 8 | `enabled` | 規則是否啟用，0 表示停用。 | INTEGER | NO | 1 | — | — |
| 9 | `is_system` | 是否為系統內建規則。 | INTEGER | NO | 0 | — | — |
| 10 | `source` | 規則來源，例如 system 或 user。 | TEXT | NO | 'user' | — | — |
| 11 | `description` | 規則用途的可讀說明。 | TEXT | YES | — | — | — |
| 12 | `created_at` | 規則建立的時間。 | TEXT | NO | — | — | — |
| 13 | `updated_at` | 規則最後更新的時間。 | TEXT | NO | — | — | — |
| 14 | `excluded_from_calculation` | 符合規則的交易是否預設排除於計算，0 表示納入、1 表示排除。 | INTEGER | NO | 0 | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `category_id` | `classification_categories` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_classification_rules_enabled_priority` | 否 | 否 | `enabled`, `target_type`, `priority` | `CREATE INDEX idx_classification_rules_enabled_priority<br>  ON classification_rules (enabled, target_type, priority)` |
| `idx_classification_rules_category` | 否 | 否 | `category_id` | `CREATE INDEX idx_classification_rules_category<br>  ON classification_rules (category_id)` |

#### DDL

```sql
CREATE TABLE "classification_rules" (
  id TEXT NOT NULL PRIMARY KEY,
  category_id TEXT NOT NULL REFERENCES "classification_categories" (id),
  target_type TEXT,
  field TEXT NOT NULL,
  operator TEXT NOT NULL,
  pattern TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_system INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'user',
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, excluded_from_calculation INTEGER NOT NULL DEFAULT 0
CHECK (excluded_from_calculation IN (0, 1)))
```

### `connector_settings`

> 用途：每個外部金融資料連接器的認證設定、公開設定與同步游標。
> 注意：encrypted_config 儲存敏感憑證；public_config 僅供非敏感的連接器設定使用。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 設定記錄的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 連接器的穩定識別碼，每個連接器只有一筆設定。 | TEXT | NO | — | — | — |
| 3 | `encrypted_config` | 使用 Worker 設定的金鑰加密後的認證與私密設定。 | TEXT | NO | — | — | — |
| 4 | `sync_cursor` | 連接器下次增量同步使用的游標或狀態。 | TEXT | YES | — | — | — |
| 5 | `created_at` | 連接器設定首次建立的時間。 | TEXT | NO | — | — | — |
| 6 | `updated_at` | 連接器設定最後更新的時間。 | TEXT | NO | — | — | — |
| 7 | `public_config` | 不含敏感資訊、可供前端或同步流程讀取的 JSON 設定。 | TEXT | YES | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE "connector_settings" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  encrypted_config TEXT NOT NULL,
  sync_cursor TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, public_config TEXT,
  UNIQUE (connector_id)
)
```

### `credit_card_bills`

> 用途：信用卡依帳單週期整理的帳單主檔。
> 注意：此表描述帳單，不是逐筆交易；逐筆刷卡資料仍位於 bank_transactions。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 帳單的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 產生此帳單的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `account_id` | 所屬信用卡帳戶的 bank_accounts 識別碼。 | TEXT | NO | — | — | — |
| 4 | `source_id` | 外部來源系統提供的帳單識別碼。 | TEXT | NO | — | — | — |
| 5 | `billing_period` | 帳單週期，格式通常為 YYYY-MM。 | TEXT | NO | — | — | — |
| 6 | `statement_amount` | 本期帳單總額。 | INTEGER | YES | — | — | — |
| 7 | `minimum_payment` | 本期最低應繳金額。 | INTEGER | YES | — | — | — |
| 8 | `paid_amount` | 目前已繳付的金額。 | INTEGER | YES | — | — | — |
| 9 | `is_paid` | 帳單是否已繳清的旗標。 | INTEGER | YES | — | — | — |
| 10 | `payment_due_date` | 帳單繳款期限。 | TEXT | YES | — | — | — |
| 11 | `statement_closing_date` | 帳單結帳日。 | TEXT | YES | — | — | — |
| 12 | `currency` | 帳單金額使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |
| 13 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 14 | `created_at` | 帳單首次寫入的時間。 | TEXT | NO | — | — | — |
| 15 | `updated_at` | 帳單最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `account_id` | `bank_accounts` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_credit_card_bills_account_period` | 否 | 否 | `account_id`, `billing_period` | `CREATE INDEX idx_credit_card_bills_account_period<br>  ON credit_card_bills (account_id, billing_period)` |
| `idx_credit_card_bills_page` | 否 | 否 | `billing_period`, `account_id`, `id` | `CREATE INDEX idx_credit_card_bills_page<br>  ON credit_card_bills (billing_period DESC, account_id ASC, id ASC)` |

#### DDL

```sql
CREATE TABLE "credit_card_bills" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES "bank_accounts" (id),
  source_id TEXT NOT NULL,
  billing_period TEXT NOT NULL,
  statement_amount INTEGER,
  minimum_payment INTEGER,
  paid_amount INTEGER,
  is_paid INTEGER,
  payment_due_date TEXT,
  statement_closing_date TEXT,
  currency TEXT NOT NULL DEFAULT 'TWD',
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connector_id, account_id, billing_period)
)
```

### `einvoice_sync_run_items`

> 用途：電子發票持久化同步中，每張發票的明細擷取工作與待寫入資料。
> 注意：同一 run_id 與 invoice_source_id 只保留一筆工作；以租約防止重複處理，全部完成後才將資料寫入正式發票表。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 發票同步項目的識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `run_id` | 所屬 einvoice_sync_runs 執行記錄；刪除執行記錄時一併刪除項目。 | TEXT | NO | — | — | — |
| 3 | `invoice_source_id` | 外部來源的發票識別碼，用於同一輪同步內去重。 | TEXT | NO | — | — | — |
| 4 | `header_json` | 取得發票清單時保存的發票表頭 JSON。 | TEXT | NO | — | — | — |
| 5 | `normalized_invoice_json` | 待寫入正式 invoices 表的正規化發票 JSON。 | TEXT | NO | — | — | — |
| 6 | `detail_key` | 明細擷取工作的識別鍵。 | TEXT | YES | — | — | — |
| 7 | `detail_metadata_json` | 呼叫發票明細 API 所需的工作參數 JSON。 | TEXT | YES | — | — | — |
| 8 | `detail_items_json` | 已擷取、待寫入正式明細表的發票品項 JSON。 | TEXT | YES | — | — | — |
| 9 | `line_item_count` | 此發票已取得的品項明細筆數。 | INTEGER | NO | 0 | — | — |
| 10 | `status` | 工作狀態：pending 待處理、processing 處理中、done 已完成。 | TEXT | NO | — | — | — |
| 11 | `attempt_count` | 此項目被領取處理的累計次數。 | INTEGER | NO | 0 | — | — |
| 12 | `last_error` | 此項目最近一次處理失敗的錯誤訊息。 | TEXT | YES | — | — | — |
| 13 | `lease_token` | 領取此項目的租約識別碼，用於確認完成或重試操作的擁有權。 | TEXT | YES | — | — | — |
| 14 | `lease_expires_at` | 項目租約到期時間，逾期後可重新領取。 | TEXT | YES | — | — | — |
| 15 | `created_at` | 項目首次建立的時間。 | TEXT | NO | — | — | — |
| 16 | `updated_at` | 項目最後更新的時間。 | TEXT | NO | — | — | — |
| 17 | `completed_at` | 項目完成明細擷取的時間。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `run_id` | `einvoice_sync_runs` | `id` | NO ACTION | CASCADE |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_einvoice_sync_run_items_claim` | 否 | 否 | `run_id`, `status`, `lease_expires_at`, `created_at` | `CREATE INDEX idx_einvoice_sync_run_items_claim<br>  ON einvoice_sync_run_items (run_id, status, lease_expires_at, created_at)` |

#### DDL

```sql
CREATE TABLE "einvoice_sync_run_items" (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES "einvoice_sync_runs" (id) ON DELETE CASCADE,
  invoice_source_id TEXT NOT NULL,
  header_json TEXT NOT NULL,
  normalized_invoice_json TEXT NOT NULL,
  detail_key TEXT,
  detail_metadata_json TEXT,
  detail_items_json TEXT,
  line_item_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (run_id, invoice_source_id)
)
```

### `einvoice_sync_runs`

> 用途：電子發票跨 Queue invocation 執行的持久化同步記錄。
> 注意：同一連接器同時只允許一筆有效執行；以 chunk 租約協調分批明細擷取，promoted_at 標示正式資料已寫入，讓重送可安全接續結案。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 此次電子發票同步執行的識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 連接器識別碼，固定為 einvoice。 | TEXT | NO | 'einvoice' | — | — |
| 3 | `trigger` | 啟動來源：manual 手動同步或 scheduled 排程同步。 | TEXT | NO | — | — | — |
| 4 | `sync_job_id` | 對應的 sync_jobs 工作；工作刪除時設為 NULL。 | TEXT | YES | — | — | — |
| 5 | `scheduled_batch_id` | 所屬排程同步批次；手動同步或批次刪除時為 NULL。 | TEXT | YES | — | — | — |
| 6 | `settings_version` | 此次執行使用的連接器設定更新時間，用於檢查設定版本是否仍一致。 | TEXT | YES | — | — | — |
| 7 | `status` | 同步狀態：queued、initializing、processing、completed、failed 或 needs_user_action。 | TEXT | NO | — | — | — |
| 8 | `total_item_count` | 此次執行包含的發票工作總數。 | INTEGER | NO | 0 | — | — |
| 9 | `pending_item_count` | 尚待處理的發票工作數。 | INTEGER | NO | 0 | — | — |
| 10 | `processing_item_count` | 已領取且正在處理的發票工作數。 | INTEGER | NO | 0 | — | — |
| 11 | `done_item_count` | 已完成的發票工作數。 | INTEGER | NO | 0 | — | — |
| 12 | `line_item_count` | 已完成發票工作的品項明細總數。 | INTEGER | NO | 0 | — | — |
| 13 | `new_invoice_count` | 寫入正式表時真正新增的發票筆數，不包含更新既有發票。 | INTEGER | NO | 0 | — | — |
| 14 | `session_refresh_count` | 此次執行因 session 失效而重新初始化的累計次數。 | INTEGER | NO | 0 | — | — |
| 15 | `last_error` | 此次執行最近一次失敗或需要使用者處理的錯誤訊息。 | TEXT | YES | — | — | — |
| 16 | `chunk_lease_owner` | 目前取得分批處理租約的執行者識別碼。 | TEXT | YES | — | — | — |
| 17 | `chunk_lease_expires_at` | 分批處理租約到期時間。 | TEXT | YES | — | — | — |
| 18 | `created_at` | 同步執行記錄建立的時間。 | TEXT | NO | — | — | — |
| 19 | `updated_at` | 同步執行記錄最後更新的時間。 | TEXT | NO | — | — | — |
| 20 | `promoted_at` | 暫存發票與明細成功寫入正式表的時間。 | TEXT | YES | — | — | — |
| 21 | `completed_at` | 此次同步成功、失敗或需要使用者處理而結案的時間。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `scheduled_batch_id` | `scheduled_sync_batches` | `id` | NO ACTION | SET NULL |
| `sync_job_id` | `sync_jobs` | `id` | NO ACTION | SET NULL |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_einvoice_sync_runs_one_active` | 是 | 是 | `connector_id` | `CREATE UNIQUE INDEX idx_einvoice_sync_runs_one_active<br>  ON einvoice_sync_runs (connector_id)<br>  WHERE status IN ('queued', 'initializing', 'processing')` |
| `idx_einvoice_sync_runs_completed` | 否 | 否 | `completed_at` | `CREATE INDEX idx_einvoice_sync_runs_completed<br>  ON einvoice_sync_runs (completed_at DESC)` |

#### DDL

```sql
CREATE TABLE "einvoice_sync_runs" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL DEFAULT 'einvoice'
    CHECK (connector_id = 'einvoice'),
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
  sync_job_id TEXT REFERENCES "sync_jobs" (id) ON DELETE SET NULL,
  scheduled_batch_id TEXT REFERENCES "scheduled_sync_batches" (id) ON DELETE SET NULL,
  settings_version TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'initializing', 'processing', 'completed', 'failed', 'needs_user_action'
  )),
  total_item_count INTEGER NOT NULL DEFAULT 0,
  pending_item_count INTEGER NOT NULL DEFAULT 0,
  processing_item_count INTEGER NOT NULL DEFAULT 0,
  done_item_count INTEGER NOT NULL DEFAULT 0,
  line_item_count INTEGER NOT NULL DEFAULT 0,
  new_invoice_count INTEGER NOT NULL DEFAULT 0,
  session_refresh_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  chunk_lease_owner TEXT,
  chunk_lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  promoted_at TEXT,
  completed_at TEXT
)
```

### `exchange_rates`

> 用途：將外幣換算為新台幣時使用的最新匯率。
> 注意：net_worth 計算會使用 rate_to_twd；找不到非 TWD 匯率時不會硬算。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `currency` | 外幣幣別代碼，也是此表的主鍵。 | TEXT | NO | — | 1 | — |
| 2 | `rate_to_twd` | 一單位該幣別換算成 TWD 的匯率。 | REAL | NO | — | — | — |
| 3 | `updated_at` | 匯率最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE "exchange_rates" (
  currency TEXT NOT NULL PRIMARY KEY,
  rate_to_twd REAL NOT NULL,
  updated_at TEXT NOT NULL
)
```

### `investment_positions`

> 用途：投資帳戶在特定日期的持倉、成本、損益與資產市值快照。
> 注意：同一 connector、source 與日期可有一組持倉；最新查詢先取各 connector、asset type 的原始最新 snapshot，再以台灣曆日依可辨識的 broker、account、market scope 去重，未知帳戶維持 connector 隔離。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 持倉快照的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 產生此持倉的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `source_id` | 外部來源系統提供的持倉識別碼。 | TEXT | NO | — | — | — |
| 4 | `asset_type` | 資產類型，目前限制為 stock、etf、fund 或 crypto；crypto 為加密貨幣交易所持倉，市值為同步當下換算的台幣。 | TEXT | NO | — | — | — |
| 5 | `symbol` | 證券、基金或 ETF 的代號；crypto 為大寫幣種代碼，合約權益與錢包總值為 NULL。 | TEXT | YES | — | — | — |
| 6 | `name` | 投資標的名稱；crypto 的幣種列為交易所名稱，合約權益與錢包總值為帳戶名稱。 | TEXT | NO | — | — | — |
| 7 | `broker_no` | 證券商代碼；來源無法可靠辨識時為 NULL。 | TEXT | YES | — | — | — |
| 8 | `broker_account` | 證券商帳號；來源無法可靠辨識時為 NULL。 | TEXT | YES | — | — | — |
| 9 | `market` | 市場代碼，例如 TW 或 US；來源無法可靠辨識時為 NULL。 | TEXT | YES | — | — | — |
| 10 | `quantity` | 持有數量。 | REAL | YES | — | — | — |
| 11 | `market_value` | 持倉的市場價值，保留來源提供的原幣小數。 | REAL | YES | — | — | — |
| 12 | `cash_balance` | 此投資帳戶或資產項目中的現金餘額，保留來源提供的原幣小數。 | REAL | YES | — | — | — |
| 13 | `cost_basis` | 來源提供的持倉成本；來源未提供時為 NULL，不由市值與損益反推。 | REAL | YES | — | — | — |
| 14 | `unrealized_pnl` | 來源提供的未實現損益；來源未提供時為 NULL，不由市值與成本反推。 | REAL | YES | — | — | — |
| 15 | `currency` | 市值與現金使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |
| 16 | `as_of_date` | 持倉快照所代表的日期。 | TEXT | NO | — | — | — |
| 17 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 18 | `created_at` | 持倉首次寫入的時間。 | TEXT | NO | — | — | — |
| 19 | `updated_at` | 持倉最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_investment_positions_cost_connectors` | 否 | 是 | `connector_id` | `CREATE INDEX idx_investment_positions_cost_connectors<br>  ON investment_positions (connector_id)<br>  WHERE cost_basis IS NOT NULL` |
| `idx_investment_positions_as_of_date` | 否 | 否 | `as_of_date` | `CREATE INDEX idx_investment_positions_as_of_date<br>  ON investment_positions (as_of_date)` |
| `idx_investment_positions_asset_type` | 否 | 否 | `asset_type` | `CREATE INDEX idx_investment_positions_asset_type<br>  ON investment_positions (asset_type)` |
| `idx_investment_positions_identity_scope` | 否 | 否 | `broker_no`, `broker_account`, `market`, `as_of_date`, `updated_at` | `CREATE INDEX idx_investment_positions_identity_scope<br>  ON investment_positions (broker_no, broker_account, market, as_of_date DESC, updated_at DESC)` |
| `idx_investment_positions_latest_scope` | 否 | 否 | `connector_id`, `asset_type`, `as_of_date` | `CREATE INDEX idx_investment_positions_latest_scope<br>  ON investment_positions (connector_id, asset_type, as_of_date DESC)` |
| `idx_investment_positions_page` | 否 | 否 | `as_of_date`, `asset_type`, `name`, `id` | `CREATE INDEX idx_investment_positions_page<br>  ON investment_positions (as_of_date DESC, asset_type ASC, name ASC, id ASC)` |

#### DDL

```sql
CREATE TABLE "investment_positions" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  asset_type TEXT NOT NULL CHECK (asset_type IN ('stock', 'etf', 'fund', 'crypto')),
  symbol TEXT,
  name TEXT NOT NULL,
  broker_no TEXT,
  broker_account TEXT,
  market TEXT,
  quantity REAL,
  market_value REAL,
  cash_balance REAL,
  cost_basis REAL,
  unrealized_pnl REAL,
  currency TEXT NOT NULL DEFAULT 'TWD',
  as_of_date TEXT NOT NULL,
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (connector_id, source_id, as_of_date)
)
```

### `investment_transactions`

> 用途：投資帳戶的買賣、配息或其他證券交易明細。
> 注意：account_id 是外部投資帳戶識別碼，不直接 FK 到 bank_accounts；effective_date 用於列表排序。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 投資交易的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 產生此交易的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `account_id` | 外部券商或投資帳戶識別碼。 | TEXT | NO | — | — | — |
| 4 | `source_id` | 外部來源系統提供的交易識別碼。 | TEXT | NO | — | — | — |
| 5 | `broker_no` | 券商或分公司代碼。 | TEXT | YES | — | — | — |
| 6 | `broker_account` | 券商帳號或交割帳號。 | TEXT | YES | — | — | — |
| 7 | `broker_name` | 券商或交易機構名稱。 | TEXT | YES | — | — | — |
| 8 | `symbol` | 交易標的代號。 | TEXT | YES | — | — | — |
| 9 | `name` | 交易標的名稱。 | TEXT | YES | — | — | — |
| 10 | `asset_type` | 資產類型，例如 stock、etf、fund、bond 或 unknown。 | TEXT | YES | — | — | — |
| 11 | `trade_date` | 交易發生日期。 | TEXT | YES | — | — | — |
| 12 | `posted_date` | 交易正式入帳日期。 | TEXT | YES | — | — | — |
| 13 | `transaction_code` | 外部系統的交易類型代碼。 | TEXT | YES | — | — | — |
| 14 | `transaction_name` | 外部系統的交易類型名稱。 | TEXT | YES | — | — | — |
| 15 | `quantity` | 交易數量。 | REAL | YES | — | — | — |
| 16 | `price` | 每單位成交或計算價格。 | REAL | YES | — | — | — |
| 17 | `amount` | 交易總金額。 | INTEGER | YES | — | — | — |
| 18 | `currency` | 交易金額使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |
| 19 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 20 | `created_at` | 交易首次寫入的時間。 | TEXT | NO | — | — | — |
| 21 | `updated_at` | 交易最後更新的時間。 | TEXT | NO | — | — | — |
| 22 | `effective_date` | 由 trade_date 優先、posted_date 備援產生的排序日期。 | TEXT | YES | — | — | virtual |
| 23 | `realized_pnl` | 來源提供的賣出已實現損益（已扣手續費與交易稅）；買進或來源沒有完整成本時為 NULL。 | REAL | YES | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_investment_transactions_trade_date` | 否 | 否 | `trade_date` | `CREATE INDEX idx_investment_transactions_trade_date<br>  ON investment_transactions (trade_date)` |
| `idx_investment_transactions_symbol` | 否 | 否 | `symbol` | `CREATE INDEX idx_investment_transactions_symbol<br>  ON investment_transactions (symbol)` |
| `idx_investment_transactions_effective_updated` | 否 | 否 | `effective_date`, `updated_at`, `id` | `CREATE INDEX idx_investment_transactions_effective_updated<br>  ON investment_transactions (effective_date DESC, updated_at DESC, id DESC)` |

#### DDL

```sql
CREATE TABLE "investment_transactions" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  broker_no TEXT,
  broker_account TEXT,
  broker_name TEXT,
  symbol TEXT,
  name TEXT,
  asset_type TEXT CHECK (asset_type IN ('stock', 'etf', 'fund', 'bond', 'unknown')),
  trade_date TEXT,
  posted_date TEXT,
  transaction_code TEXT,
  transaction_name TEXT,
  quantity REAL,
  price REAL,
  amount INTEGER,
  currency TEXT NOT NULL DEFAULT 'TWD',
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, effective_date TEXT AS (COALESCE(trade_date, posted_date, '')), realized_pnl REAL,
  UNIQUE (connector_id, account_id, source_id)
)
```

### `invoice_line_items`

> 用途：電子發票底下的商品或服務明細。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 發票明細的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `invoice_id` | 所屬 invoices 記錄的識別碼。 | TEXT | NO | — | — | — |
| 3 | `connector_id` | 取得此明細的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 4 | `invoice_source_id` | 外部來源發票識別碼，用於同步比對。 | TEXT | NO | — | — | — |
| 5 | `source_id` | 外部來源明細識別碼。 | TEXT | NO | — | — | — |
| 6 | `line_number` | 明細在發票中的順序。 | INTEGER | NO | — | — | — |
| 7 | `description` | 商品或服務描述。 | TEXT | NO | — | — | — |
| 8 | `quantity` | 購買數量。 | REAL | YES | — | — | — |
| 9 | `unit_price` | 單位價格。 | INTEGER | YES | — | — | — |
| 10 | `amount` | 此明細的小計金額。 | INTEGER | NO | — | — | — |
| 11 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 12 | `created_at` | 明細首次寫入的時間。 | TEXT | NO | — | — | — |
| 13 | `updated_at` | 明細最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `invoice_id` | `invoices` | `id` | NO ACTION | CASCADE |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_invoice_line_items_invoice_id` | 否 | 否 | `invoice_id` | `CREATE INDEX idx_invoice_line_items_invoice_id<br>  ON invoice_line_items (invoice_id)` |
| `idx_invoice_line_items_invoice_source` | 否 | 否 | `connector_id`, `invoice_source_id` | `CREATE INDEX idx_invoice_line_items_invoice_source<br>  ON invoice_line_items (connector_id, invoice_source_id)` |

#### DDL

```sql
CREATE TABLE "invoice_line_items" (
  id TEXT NOT NULL PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  invoice_source_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  description TEXT NOT NULL,
  quantity REAL,
  unit_price INTEGER,
  amount INTEGER NOT NULL,
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (invoice_id) REFERENCES "invoices" (id) ON DELETE CASCADE,
  UNIQUE (connector_id, invoice_source_id, source_id)
)
```

### `invoice_matching_rules`

> 用途：使用者在手動配對時建立的部分金額發票配對規則。
> 注意：同一賣方與刷卡摘要前綴的組合只儲存一次。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 規則識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `seller_name` | 須完全相符的發票賣方名稱。 | TEXT | NO | — | — | — |
| 3 | `summary_prefix` | 刷卡摘要的開頭文字。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE invoice_matching_rules (
  id TEXT NOT NULL PRIMARY KEY,
  seller_name TEXT NOT NULL,
  summary_prefix TEXT NOT NULL,
  UNIQUE (seller_name, summary_prefix)
)
```

### `invoice_transaction_preferences`

> 用途：使用者對電子發票與銀行交易是否關聯的決策。
> 注意：invoice_id 與非 NULL 的 transaction_id 分別以 FK 參照 invoices、bank_transactions，採 NO ACTION 保留使用者決策；linked 必須指定交易，separate 可為 NULL。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `invoice_id` | 套用決策的 invoices 記錄識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `transaction_id` | 被關聯的 bank_transactions 識別碼；separate 時為 NULL。 | TEXT | YES | — | — | — |
| 3 | `decision` | 關聯決策，目前限制為 linked 或 separate。 | TEXT | NO | — | — | — |
| 4 | `created_at` | 決策首次建立的時間。 | TEXT | NO | — | — | — |
| 5 | `updated_at` | 決策最後更新的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `transaction_id` | `bank_transactions` | `id` | NO ACTION | NO ACTION |
| `invoice_id` | `invoices` | `id` | NO ACTION | NO ACTION |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_invoice_transaction_preferences_updated_at` | 否 | 否 | `updated_at` | `CREATE INDEX idx_invoice_transaction_preferences_updated_at<br>  ON invoice_transaction_preferences (updated_at)` |
| `idx_invoice_transaction_preferences_transaction` | 否 | 否 | `transaction_id` | `CREATE INDEX idx_invoice_transaction_preferences_transaction<br>  ON invoice_transaction_preferences (transaction_id)` |
| `idx_invoice_transaction_preferences_linked_transaction` | 是 | 是 | `transaction_id` | `CREATE UNIQUE INDEX idx_invoice_transaction_preferences_linked_transaction<br>  ON invoice_transaction_preferences (transaction_id)<br>  WHERE decision = 'linked'` |

#### DDL

```sql
CREATE TABLE "invoice_transaction_preferences" (
  invoice_id TEXT NOT NULL PRIMARY KEY REFERENCES invoices (id),
  transaction_id TEXT REFERENCES bank_transactions (id),
  decision TEXT NOT NULL CHECK (decision IN ('linked', 'separate')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (decision = 'linked' AND transaction_id IS NOT NULL)
    OR decision = 'separate'
  )
)
```

### `invoices`

> 用途：電子發票的抬頭與總額主檔。
> 注意：商品明細另存於 invoice_line_items；同一 connector 與 source_id 只保留一張發票。excluded_from_calculation 是使用者設定，同步 upsert 只更新來源欄位，不得覆寫此欄位；變更此欄位也不更新 updated_at。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 發票的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 取得此發票的外部連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `source_id` | 外部來源系統提供的發票識別碼。 | TEXT | NO | — | — | — |
| 4 | `invoice_number` | 發票字軌號碼或發票號碼。 | TEXT | YES | — | — | — |
| 5 | `invoice_date` | 發票開立日期。 | TEXT | NO | — | — | — |
| 6 | `seller_name` | 賣方或開立人名稱。 | TEXT | YES | — | — | — |
| 7 | `amount` | 發票總金額。 | INTEGER | NO | — | — | — |
| 8 | `raw_payload` | 連接器回傳的原始或正規化 JSON。 | TEXT | YES | — | — | — |
| 9 | `created_at` | 發票首次寫入的時間。 | TEXT | NO | — | — | — |
| 10 | `updated_at` | 發票最後更新的時間。 | TEXT | NO | — | — | — |
| 11 | `excluded_from_calculation` | 未配對到銀行或信用卡交易時，是否將此純發票活動排除於收支計算；0 表示納入（預設）、1 表示排除。現金消費的發票在提款時已計入支出，可逐筆排除以免重複計算；配對交易後改以交易的計算偏好為準。 | INTEGER | NO | 0 | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_invoices_updated_at` | 否 | 否 | `updated_at` | `CREATE INDEX idx_invoices_updated_at<br>  ON invoices (updated_at)` |
| `idx_invoices_invoice_date` | 否 | 否 | `invoice_date` | `CREATE INDEX idx_invoices_invoice_date<br>  ON invoices (invoice_date)` |
| `idx_invoices_page` | 否 | 否 | `invoice_date`, `updated_at`, `id` | `CREATE INDEX idx_invoices_page<br>  ON invoices (invoice_date DESC, updated_at DESC, id DESC)` |

#### DDL

```sql
CREATE TABLE "invoices" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  invoice_number TEXT,
  invoice_date TEXT NOT NULL,
  seller_name TEXT,
  amount INTEGER NOT NULL,
  raw_payload TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, excluded_from_calculation INTEGER NOT NULL DEFAULT 0
  CHECK (excluded_from_calculation IN (0, 1)),
  UNIQUE (connector_id, source_id)
)
```

### `manual_assets`

> 用途：使用者手動登錄、無法由銀行或投資連接器同步的資產。
> 注意：資產目前的金額與歷史值存於 net_worth_history，asset_type 對應此表的 id。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 手動資產的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `name` | 前端顯示的資產名稱。 | TEXT | NO | — | — | — |
| 3 | `category` | 資產分類，例如房產、現金或其他。 | TEXT | NO | — | — | — |
| 4 | `note` | 使用者補充的備註。 | TEXT | YES | — | — | — |
| 5 | `created_at` | 手動資產建立的時間。 | TEXT | NO | — | — | — |
| 6 | `currency` | 資產估值使用的幣別，預設為 TWD。 | TEXT | NO | 'TWD' | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE "manual_assets" (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
, currency TEXT NOT NULL DEFAULT 'TWD')
```

### `manual_recurring_expenses`

> 用途：手動建立的定期支出預估，不產生交易。
> 注意：新增時不可重複使用來源。銀行去重後可保留多筆設定，重複項目暫停預估。解除連結後保留手動項目並清除扣款帳戶。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 手動項目識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `account_id` | 選填的扣款帳戶。 | TEXT | YES | — | — | — |
| 3 | `name` | 支出名稱。 | TEXT | NO | — | — | — |
| 4 | `kind` | 支出類型。 | TEXT | NO | — | — | — |
| 5 | `amount` | 每期原幣金額。 | REAL | NO | — | — | — |
| 6 | `interval_months` | 每期間隔月數。 | INTEGER | NO | — | — | — |
| 7 | `next_date` | 推算未來各期的基準扣款日。 | TEXT | NO | — | — | — |
| 8 | `currency` | 每期金額幣別，預設為新台幣。 | TEXT | NO | 'TWD' | — | — |
| 9 | `transaction_id` | 隨換號移轉的來源扣款交易，實際扣款金額與幣別取自該交易，獨立於預估。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `transaction_id` | `bank_transactions` | `id` | NO ACTION | SET NULL |
| `account_id` | `bank_accounts` | `id` | NO ACTION | SET NULL |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_manual_recurring_transaction` | 否 | 否 | `transaction_id` | `CREATE INDEX idx_manual_recurring_transaction ON manual_recurring_expenses(transaction_id)` |

#### DDL

```sql
CREATE TABLE manual_recurring_expenses (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT REFERENCES bank_accounts(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  interval_months INTEGER NOT NULL CHECK (interval_months IN (1, 2, 3, 6, 12)),
  next_date TEXT NOT NULL
, currency TEXT NOT NULL DEFAULT 'TWD', transaction_id TEXT REFERENCES bank_transactions(id) ON DELETE SET NULL)
```

### `manual_sync_runs`

> 用途：使用者按下同步後交由 Queue consumer 執行的背景手動同步，讓前端離開或重新整理不影響同步。
> 注意：每個來源同時最多一個 queued 或 running run；來源的同步鎖被其他同步占用時不建立。Queue 訊息只帶 run ID，不保存憑證、OTP、驗證碼或 session；需要使用者輸入的 challenge 仍只存於來源的加密設定。只有持有同步鎖的 queued run 能轉為 running，重送訊息不會再次登入銀行。已結案超過 7 天的 run 由 Cron 恢復流程清除。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 背景執行 ID，也是執行期間的同步鎖 owner。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 要同步的來源。 | TEXT | NO | — | — | — |
| 3 | `scope` | 同步範圍；一般來源為 all。 | TEXT | NO | 'all' | — | — |
| 4 | `status` | queued 排隊中、running 執行中、completed 完成、failed 失敗、needs_user_action 需要使用者處理、cancelled 已取消。 | TEXT | NO | — | — | — |
| 5 | `error_code` | 失敗或需要處理時的 API 錯誤代碼，供前端決定後續操作。 | TEXT | YES | — | — | — |
| 6 | `last_error` | 已遮蔽敏感資訊的錯誤訊息。 | TEXT | YES | — | — | — |
| 7 | `retry_count` | 登入前因 Browser Run 容量不足而重新排隊的次數。 | INTEGER | NO | 0 | — | — |
| 8 | `created_at` | 排入佇列的時間，用於判斷排隊逾時。 | TEXT | NO | — | — | — |
| 9 | `started_at` | Queue consumer 取得同步鎖並開始執行的時間；重新排隊時清除。 | TEXT | YES | — | — | — |
| 10 | `updated_at` | 最後一次狀態轉換的時間。 | TEXT | NO | — | — | — |
| 11 | `completed_at` | 完成、失敗、需要處理或取消而結案的時間。 | TEXT | YES | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_manual_sync_runs_completed` | 否 | 否 | `completed_at` | `CREATE INDEX idx_manual_sync_runs_completed<br>  ON manual_sync_runs (completed_at DESC)` |
| `idx_manual_sync_runs_one_active` | 是 | 是 | `connector_id` | `CREATE UNIQUE INDEX idx_manual_sync_runs_one_active<br>  ON manual_sync_runs (connector_id)<br>  WHERE status IN ('queued', 'running')` |

#### DDL

```sql
CREATE TABLE manual_sync_runs (
  id TEXT PRIMARY KEY NOT NULL,
  connector_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'all',
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'running', 'completed', 'failed', 'needs_user_action', 'cancelled'
  )),
  error_code TEXT,
  last_error TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  completed_at TEXT
)
```

### `net_worth_history`

> 用途：按日期保存的淨資產或資產類別歷史數值，用於圖表與歷史查詢。
> 注意：這是由銀行餘額、投資持倉與手動資產等來源整理出的讀模型，不是單一連接器的原始資料。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 歷史點的系統識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `date` | 此數值所代表的日期。 | TEXT | NO | — | — | — |
| 3 | `net_worth` | 該日期與資產類型的金額；手動資產保留其設定幣別，其餘讀模型通常以 TWD 表示。 | INTEGER | NO | — | — | — |
| 4 | `asset_type` | 資產類型，例如 total、deposit、stock、tw_stock、fund、crypto 或手動資產 id；tw_stock 是直接券商的台股市值，圖表查詢與集保台股 stock 合併，集保有資料的日期以集保為準。 | TEXT | NO | 'total' | — | — |
| 5 | `source` | 數值來源，例如 bank、manual 或 connector ID；股票有集保的台股市值，以及直接券商（sinotrade）的台股 tw_stock 與海外帳戶台幣市值 stock。 | TEXT | NO | — | — | — |
| 6 | `snapshotted_at` | 此歷史點實際建立或重算的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_net_worth_history_date` | 否 | 否 | `date` | `CREATE INDEX idx_net_worth_history_date<br>  ON net_worth_history (date)` |
| `idx_net_worth_history_page` | 否 | 否 | `date`, `source`, `asset_type`, `id` | `CREATE INDEX idx_net_worth_history_page<br>  ON net_worth_history (date DESC, source ASC, asset_type ASC, id ASC)` |

#### DDL

```sql
CREATE TABLE "net_worth_history" (
  id TEXT NOT NULL PRIMARY KEY,
  date TEXT NOT NULL,
  net_worth INTEGER NOT NULL,
  asset_type TEXT NOT NULL DEFAULT 'total',
  source TEXT NOT NULL,
  snapshotted_at TEXT NOT NULL,
  UNIQUE (source, asset_type, date)
)
```

### `notification_preferences`

> 用途：此單一部署的同步推播偏好設定。
> 注意：id 固定為 default；成功通知預設關閉，失敗、需要使用者處理與繳款提醒預設開啟。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 設定識別碼，固定為 default。 | TEXT | NO | — | 1 | — |
| 2 | `notify_success` | 是否在排程同步成功時顯示推播。 | INTEGER | NO | 0 | — | — |
| 3 | `notify_failed` | 是否在排程同步失敗時顯示推播。 | INTEGER | NO | 1 | — | — |
| 4 | `notify_needs_user_action` | 是否在同步需要 OTP、CAPTCHA 或重新登入時顯示推播。 | INTEGER | NO | 1 | — | — |
| 5 | `updated_at` | 推播偏好最後更新的時間。 | TEXT | NO | — | — | — |
| 6 | `notify_payment_due` | 是否在預設排程同步摘要附上近期繳款提醒；今天或明天到期、扣款未完成或已過期限時，即使成功通知關閉也會送出摘要。 | INTEGER | NO | 1 | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE "notification_preferences" (
  id TEXT NOT NULL PRIMARY KEY CHECK (id = 'default'),
  notify_success INTEGER NOT NULL DEFAULT 0,
  notify_failed INTEGER NOT NULL DEFAULT 1,
  notify_needs_user_action INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
, notify_payment_due INTEGER NOT NULL DEFAULT 1)
```

### `push_subscriptions`

> 用途：瀏覽器 Web Push 裝置訂閱資料。
> 注意：訂閱 payload 使用應用程式加密金鑰保存；失效的 push endpoint 會在發送時清理。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 由 push endpoint 雜湊產生的裝置訂閱識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `encrypted_subscription` | 加密保存的 endpoint、p256dh 與 auth 訂閱資料。 | TEXT | NO | — | — | — |
| 3 | `created_at` | 裝置首次登記的時間。 | TEXT | NO | — | — | — |
| 4 | `updated_at` | 裝置訂閱最後更新的時間。 | TEXT | NO | — | — | — |
| 5 | `last_success_at` | 最近一次成功送達 push service 的時間。 | TEXT | YES | — | — | — |
| 6 | `consecutive_failures` | 連續發送失敗次數，用於診斷暫時性問題。 | INTEGER | NO | 0 | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE "push_subscriptions" (
  id TEXT NOT NULL PRIMARY KEY,
  encrypted_subscription TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_success_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
)
```

### `recurring_expense_preferences`

> 用途：定期支出的自訂名稱及追蹤決定。
> 注意：按帳戶、幣別、正規化摘要及必要的方案金額識別。刪除帳戶時連帶刪除設定。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `series_key` | 定期支出識別鍵。 | TEXT | NO | — | 1 | — |
| 2 | `account_id` | 對應銀行或信用卡帳戶。 | TEXT | NO | — | — | — |
| 3 | `name` | 自訂名稱，空值表示沿用自動辨識名稱。 | TEXT | YES | — | — | — |
| 4 | `kind` | 自訂類型。 | TEXT | YES | — | — | — |
| 5 | `manual_id` | 合併後採用的手動項目。 | TEXT | YES | — | — | — |
| 6 | `distinct_id` | 已確認為不同支出的手動項目。 | TEXT | YES | — | — | — |
| 7 | `excluded` | 是否排除追蹤。 | INTEGER | NO | 0 | — | — |
| 8 | `cancelled_at` | 確認取消時對應的最後扣款日。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `distinct_id` | `manual_recurring_expenses` | `id` | NO ACTION | SET NULL |
| `manual_id` | `manual_recurring_expenses` | `id` | NO ACTION | SET NULL |
| `account_id` | `bank_accounts` | `id` | NO ACTION | CASCADE |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_recurring_expense_preferences_account` | 否 | 否 | `account_id` | `CREATE INDEX idx_recurring_expense_preferences_account<br>  ON recurring_expense_preferences(account_id)` |

#### DDL

```sql
CREATE TABLE recurring_expense_preferences (
  series_key TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  name TEXT,
  kind TEXT,
  manual_id TEXT UNIQUE REFERENCES manual_recurring_expenses(id) ON DELETE SET NULL,
  distinct_id TEXT REFERENCES manual_recurring_expenses(id) ON DELETE SET NULL,
  excluded INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  cancelled_at TEXT
)
```

### `recurring_expense_snapshot`

> 用途：全站近十二個月的定期支出辨識結果。
> 注意：預設排程結案、首次使用或手動分析時更新，分析途中保留上次成功結果。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 固定為 1，僅保留一份快照。 | INTEGER | YES | — | 1 | — |
| 2 | `analyzed_at` | 最後成功分析時間，首次分析完成前為空值。 | TEXT | YES | — | — | — |
| 3 | `token` | 分析識別碼，避免較舊分析覆蓋新結果。 | TEXT | NO | — | — | — |
| 4 | `items` | 辨識項目、扣款歷程與每期預估金額的 JSON，空值表示尚未產生結果。 | TEXT | YES | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE recurring_expense_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  analyzed_at TEXT,
  token TEXT NOT NULL,
  items TEXT
)
```

### `scheduled_sync_batch_results`

> 用途：預設排程同步批次中各工作的完成結果。
> 注意：每個 batch_id 與 job_id 只保存一筆結果；completed_at 為 NULL 表示等待排程執行，status 為 NULL 且已完成表示成員被略過。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `batch_id` | 所屬的預設排程同步批次。 | TEXT | NO | — | 1 | — |
| 2 | `job_id` | 批次成員的同步工作識別碼。 | TEXT | NO | — | 2 | — |
| 3 | `connector_id` | 此次結果所屬的連接器。 | TEXT | NO | — | — | — |
| 4 | `status` | 排程執行結果；等待執行或被略過的成員為 NULL。 | TEXT | YES | — | — | — |
| 5 | `completed_at` | 排程結果或略過決定寫入批次的時間；NULL 表示仍在等待。 | TEXT | YES | — | — | — |
| 6 | `new_invoices` | 此次工作真正新增的電子發票筆數，不包含更新既有發票。 | INTEGER | NO | 0 | — | — |
| 7 | `new_bank_transactions` | 此次工作真正新增的銀行或信用卡交易筆數，不包含更新既有交易。 | INTEGER | NO | 0 | — | — |
| 8 | `new_investment_transactions` | 此次工作真正新增的投資交易筆數，不包含更新既有交易。 | INTEGER | NO | 0 | — | — |
| 9 | `recovered_at` | 後續手動同步成功補救此排程來源的時間；NULL 表示尚未補救。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `batch_id` | `scheduled_sync_batches` | `id` | NO ACTION | CASCADE |

#### Indexes

—

#### DDL

```sql
CREATE TABLE scheduled_sync_batch_results (
  batch_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  status TEXT CHECK (status IN ('success', 'failed', 'needs_user_action')),
  completed_at TEXT, new_invoices INTEGER NOT NULL DEFAULT 0, new_bank_transactions INTEGER NOT NULL DEFAULT 0, new_investment_transactions INTEGER NOT NULL DEFAULT 0, recovered_at TEXT,
  PRIMARY KEY (batch_id, job_id),
  FOREIGN KEY (batch_id) REFERENCES scheduled_sync_batches(id) ON DELETE CASCADE
)
```

### `scheduled_sync_batches`

> 用途：各排程同步批次的狀態與同步前後資產、信用卡及貸款負債快照。
> 注意：同一 schedule_key 同時只保留一個未 claim 批次；建立時固定整輪成員，所有成員完成或略過後只允許一個 scheduler claim 推播。建立新輪次時會清理超過 30 天的已結案批次。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 批次識別碼，由 default 與 UUID 組成。 | TEXT | NO | — | 1 | — |
| 2 | `schedule_key` | 排程類型識別碼，目前固定為 default。 | TEXT | NO | 'default' | — | — |
| 3 | `notification_claimed_at` | 彙總推播被 scheduler 取得發送權的時間。 | TEXT | YES | — | — | — |
| 4 | `created_at` | 批次建立時間。 | TEXT | NO | — | — | — |
| 5 | `completed_at` | 批次所有有效成員結束並完成財務快照的時間。 | TEXT | YES | — | — | — |
| 6 | `is_baseline` | 是否為第一份同步報告；第一份只建立比較基準，不顯示增減。 | INTEGER | NO | 0 | — | — |
| 7 | `assets_before_twd` | 批次開始前以新臺幣換算的資產總額。 | INTEGER | YES | — | — | — |
| 8 | `credit_card_debt_before_twd` | 批次開始前以新臺幣換算的信用卡負債總額。 | INTEGER | YES | — | — | — |
| 9 | `missing_currencies_before` | 批次開始前缺少匯率、以新台幣 0 元計值的幣別 JSON 陣列。 | TEXT | NO | '[]' | — | — |
| 10 | `assets_after_twd` | 批次完成後以新臺幣換算的資產總額。 | INTEGER | YES | — | — | — |
| 11 | `credit_card_debt_after_twd` | 批次完成後以新臺幣換算的信用卡負債總額。 | INTEGER | YES | — | — | — |
| 12 | `missing_currencies_after` | 批次完成後缺少匯率、以新台幣 0 元計值的幣別 JSON 陣列。 | TEXT | NO | '[]' | — | — |
| 13 | `loan_debt_before_twd` | 批次開始前以新臺幣換算的貸款負債總額；遷移前建立的報告為 NULL。 | INTEGER | YES | — | — | — |
| 14 | `loan_debt_after_twd` | 批次完成後以新臺幣換算的貸款負債總額；遷移前建立的報告為 NULL。 | INTEGER | YES | — | — | — |
| 15 | `debt_balances_complete_after` | 期末有效信用卡與貸款帳戶是否均有餘額快照。1 為齊全，0 為缺漏，舊批次為 NULL。 | INTEGER | YES | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_scheduled_sync_batches_open` | 是 | 是 | `schedule_key` | `CREATE UNIQUE INDEX idx_scheduled_sync_batches_open<br>  ON scheduled_sync_batches (schedule_key)<br>  WHERE notification_claimed_at IS NULL` |
| `idx_scheduled_sync_batches_completed` | 否 | 否 | `completed_at` | `CREATE INDEX idx_scheduled_sync_batches_completed<br>  ON scheduled_sync_batches (completed_at DESC)` |

#### DDL

```sql
CREATE TABLE "scheduled_sync_batches" (
  id TEXT NOT NULL PRIMARY KEY,
  schedule_key TEXT NOT NULL DEFAULT 'default' CHECK (schedule_key = 'default'),
  notification_claimed_at TEXT,
  created_at TEXT NOT NULL
, completed_at TEXT, is_baseline INTEGER NOT NULL DEFAULT 0, assets_before_twd INTEGER, credit_card_debt_before_twd INTEGER, missing_currencies_before TEXT NOT NULL DEFAULT '[]', assets_after_twd INTEGER, credit_card_debt_after_twd INTEGER, missing_currencies_after TEXT NOT NULL DEFAULT '[]', loan_debt_before_twd INTEGER, loan_debt_after_twd INTEGER, debt_balances_complete_after INTEGER)
```

### `sync_activity_changes`

> 用途：與金融資料 promotion 同一 transaction 保存的新增紀錄與入帳事件。
> 注意：不保存 raw payload 或憑證。pending 僅為 transaction 內的候選，沒有變動即移除；紀錄 ID 不設金融資料 FK，保留歷史快照。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `run_id` | 所屬同步執行。 | TEXT | NO | — | 1 | — |
| 2 | `entity_type` | invoice、bank_transaction 或 investment_transaction。 | TEXT | NO | — | 2 | — |
| 3 | `record_id` | 同步時的原始紀錄識別碼。 | TEXT | NO | — | 3 | — |
| 4 | `change_kind` | added 新增、posted 入帳；pending 是 transaction 內的暫時候選。 | TEXT | NO | — | — | — |
| 5 | `snapshot` | 標準化活動資料的 JSON 快照，不含 raw payload。 | TEXT | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `run_id` | `sync_activity_runs` | `id` | NO ACTION | CASCADE |

#### Indexes

—

#### DDL

```sql
CREATE TABLE sync_activity_changes (
  run_id TEXT NOT NULL REFERENCES sync_activity_runs(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  change_kind TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  PRIMARY KEY (run_id, entity_type, record_id)
)
```

### `sync_activity_details`

> 用途：報告完成時沿用活動配對規則產生的活動展示快照。
> 注意：同一次執行內同一活動只保存一次；發票配對既有交易時顯示補上發票。後續同步不改寫已完成的快照。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `run_id` | 所屬同步執行，隨報告級聯刪除。 | TEXT | NO | — | 1 | — |
| 2 | `activity_id` | 來源種類及活動 ID，作為執行內的去重鍵。 | TEXT | NO | — | 2 | — |
| 3 | `snapshot` | 供 API 回傳的日期、名稱、原幣金額、變動種類、發票關係與同步時間 JSON 快照。 | TEXT | NO | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `run_id` | `sync_activity_runs` | `id` | NO ACTION | CASCADE |

#### Indexes

—

#### DDL

```sql
CREATE TABLE sync_activity_details (
  run_id TEXT NOT NULL REFERENCES sync_activity_runs(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  PRIMARY KEY (run_id, activity_id)
)
```

### `sync_activity_runs`

> 用途：同步執行與排程報告的明確關聯，涵蓋原始同步及成功的手動補救。
> 注意：published 在結果 CAS 同批次更新；materialized 為 1 才可讀取完整明細。隨報告刪除而級聯清除。一般手動與自訂排程不建立此報告。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 同步鎖所屬的執行 ID；持久化同步使用 durable run ID。 | TEXT | NO | — | 1 | — |
| 2 | `batch_id` | 固定的排程報告批次，不能依時間推測歸屬。 | TEXT | NO | — | — | — |
| 3 | `connector_id` | 此次同步的來源。 | TEXT | NO | — | — | — |
| 4 | `created_at` | 登記此次執行的時間。 | TEXT | NO | — | — | — |
| 5 | `captured_at` | 金融資料與變動快照成功寫入的時間。 | TEXT | YES | — | — | — |
| 6 | `published` | 來源結果或手動補救成功登記後為 1。 | INTEGER | NO | 0 | — | — |
| 7 | `materialized` | 活動配對與展示快照完整保存後為 1。 | INTEGER | NO | 0 | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `batch_id` | `scheduled_sync_batches` | `id` | NO ACTION | CASCADE |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_sync_activity_runs_batch` | 否 | 否 | `batch_id`, `connector_id` | `CREATE INDEX idx_sync_activity_runs_batch ON sync_activity_runs(batch_id, connector_id)` |

#### DDL

```sql
CREATE TABLE sync_activity_runs (
  id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL REFERENCES scheduled_sync_batches(id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  captured_at TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  materialized INTEGER NOT NULL DEFAULT 0
)
```

### `sync_jobs`

> 用途：每個連接器與同步範圍的排程、鎖定狀態與最近執行結果。
> 注意：Worker Cron 會依 next_run_at 找到工作並取得 lease；locked_* 欄位用來避免同一工作重複執行。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 同步工作的系統識別碼，通常由 connector_id 與 scope 組成。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 要執行同步的連接器識別碼。 | TEXT | NO | — | — | — |
| 3 | `scope` | 同步範圍，例如 all 或特定帳戶範圍。 | TEXT | NO | — | — | — |
| 4 | `enabled` | 是否啟用此同步工作。 | INTEGER | NO | 1 | — | — |
| 5 | `interval_minutes` | 同步間隔，單位為分鐘。 | INTEGER | NO | — | — | — |
| 6 | `next_run_at` | 下一次允許執行的時間。 | TEXT | NO | — | — | — |
| 7 | `locked_until` | 目前 lease 鎖定到期時間。 | TEXT | YES | — | — | — |
| 8 | `locked_by` | 取得 lease 的同步執行識別碼。 | TEXT | YES | — | — | — |
| 9 | `lock_trigger` | 取得鎖定的觸發來源，例如 manual 或 scheduled。 | TEXT | YES | — | — | — |
| 10 | `lock_scope` | 此次執行實際鎖定的細部範圍。 | TEXT | YES | — | — | — |
| 11 | `last_run_at` | 最近一次開始執行的時間。 | TEXT | YES | — | — | — |
| 12 | `last_success_at` | 最近一次成功完成的時間。 | TEXT | YES | — | — | — |
| 13 | `last_status` | 最近一次結果，例如 success、failed 或 needs_user_action。 | TEXT | YES | — | — | — |
| 14 | `last_error` | 最近一次失敗或需要使用者處理的錯誤訊息。 | TEXT | YES | — | — | — |
| 15 | `created_at` | 同步工作建立的時間。 | TEXT | NO | — | — | — |
| 16 | `updated_at` | 同步工作最後更新的時間。 | TEXT | NO | — | — | — |
| 17 | `schedule_mode` | 排程模式；inherit 使用全域設定，custom 使用工作自己的設定。 | TEXT | NO | 'inherit' | — | — |
| 18 | `preferred_time` | 每日或每週排程偏好的台北時間。 | TEXT | NO | '06:00' | — | — |
| 19 | `preferred_weekday` | 每週排程的單日相容欄位，0 代表週日、6 代表週六；有星期清單時保存清單第一天。 | INTEGER | NO | 1 | — | — |
| 20 | `preferred_weekdays` | 每週執行日的 JSON 陣列，0 代表週日、6 代表週六；NULL 沿用 preferred_weekday 單日設定。 | TEXT | YES | — | — | — |
| 21 | `last_error_code` | 最近一次失敗或需要使用者處理的 API 錯誤代碼，供前端接續驗證流程；成功時清空。 | TEXT | YES | — | — | — |
| 22 | `lock_phase` | 持有同步鎖的一般同步目前階段：login 登入、fetching 取得資料、saving 儲存結果；取得或釋放鎖時清空。 | TEXT | YES | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_sync_jobs_due` | 否 | 否 | `enabled`, `next_run_at` | `CREATE INDEX idx_sync_jobs_due<br>  ON sync_jobs (enabled, next_run_at)` |

#### DDL

```sql
CREATE TABLE "sync_jobs" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_minutes INTEGER NOT NULL,
  next_run_at TEXT NOT NULL,
  locked_until TEXT,
  locked_by TEXT,
  lock_trigger TEXT CHECK (lock_trigger IS NULL OR lock_trigger IN ('manual', 'scheduled')),
  lock_scope TEXT,
  last_run_at TEXT,
  last_success_at TEXT,
  last_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, schedule_mode TEXT NOT NULL DEFAULT 'inherit'
  CHECK (schedule_mode IN ('inherit', 'custom')), preferred_time TEXT NOT NULL DEFAULT '06:00', preferred_weekday INTEGER NOT NULL DEFAULT 1
  CHECK (preferred_weekday BETWEEN 0 AND 6), preferred_weekdays TEXT, last_error_code TEXT, lock_phase TEXT,
  UNIQUE (connector_id, scope)
)
```

### `sync_schedule_settings`

> 用途：所有使用 inherit 模式之同步工作的全域預設排程。
> 注意：id 固定為 default；修改設定時會同步重算繼承此設定的 sync_jobs。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 設定識別碼，固定為 default。 | TEXT | NO | — | 1 | — |
| 2 | `interval_minutes` | 預設同步間隔，單位為分鐘。 | INTEGER | NO | — | — | — |
| 3 | `preferred_time` | 預設每日或每週執行時間，使用台北時間。 | TEXT | NO | — | — | — |
| 4 | `timezone` | 排程使用的時區，目前為 Asia/Taipei。 | TEXT | NO | — | — | — |
| 5 | `updated_at` | 全域排程最後更新的時間。 | TEXT | NO | — | — | — |
| 6 | `preferred_weekday` | 每週排程的預設單日相容欄位，0 代表週日、6 代表週六；有星期清單時保存清單第一天。 | INTEGER | NO | 1 | — | — |
| 7 | `preferred_weekdays` | 每週預設執行日的 JSON 陣列，0 代表週日、6 代表週六；NULL 沿用 preferred_weekday 單日設定。 | TEXT | YES | — | — | — |

#### Foreign keys

—

#### Indexes

—

#### DDL

```sql
CREATE TABLE "sync_schedule_settings" (
  id TEXT NOT NULL PRIMARY KEY CHECK (id = 'default'),
  interval_minutes INTEGER NOT NULL,
  preferred_time TEXT NOT NULL,
  timezone TEXT NOT NULL,
  updated_at TEXT NOT NULL
, preferred_weekday INTEGER NOT NULL DEFAULT 1
  CHECK (preferred_weekday BETWEEN 0 AND 6), preferred_weekdays TEXT)
```

### `sync_write_staging`

> 用途：同步流程寫入正式資料表前的暫存資料。
> 注意：payload 必須是合法 JSON；同步完成或失敗後會清理，避免部分同步結果直接暴露為正式資料。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `run_id` | 此次同步執行的識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `entity_type` | 暫存資料的實體類型，例如 bank_transaction。 | TEXT | NO | — | 2 | — |
| 3 | `record_key` | 該實體在此次同步中的去重與覆寫鍵。 | TEXT | NO | — | 3 | — |
| 4 | `payload` | 待寫入正式表的正規化 JSON 資料。 | TEXT | NO | — | — | — |
| 5 | `created_at` | 暫存資料建立的時間。 | TEXT | NO | — | — | — |

#### Foreign keys

—

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_sync_write_staging_created_at` | 否 | 否 | `created_at` | `CREATE INDEX idx_sync_write_staging_created_at<br>  ON sync_write_staging (created_at)` |

#### DDL

```sql
CREATE TABLE sync_write_staging (
  run_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  record_key TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, entity_type, record_key)
)
```

### `tdcc_sync_run_items`

> 用途：集保持久化同步中，依帳戶、任務與分頁拆分的工作及取得結果。
> 注意：以 run_id、task_type、task_key 與 page_cursor 唯一識別工作；透過項目租約支援 Queue 重送與分頁接續。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 集保同步工作項目的識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `run_id` | 所屬 tdcc_sync_runs 執行記錄；刪除執行記錄時一併刪除項目。 | TEXT | NO | — | — | — |
| 3 | `task_type` | 此項目負責的資料擷取任務類型，目前為 bank_page 或 trade_page。 | TEXT | NO | — | — | — |
| 4 | `task_key` | 同一任務類型內用於區分工作範圍的識別鍵。 | TEXT | NO | '' | — | — |
| 5 | `account_id` | 此項目對應的帳戶識別碼；非帳戶層級工作可為 NULL。 | TEXT | YES | — | — | — |
| 6 | `page_cursor` | 此次分頁請求的游標；未使用游標時為空字串。 | TEXT | NO | '' | — | — |
| 7 | `next_page_cursor` | 外部來源回報的下一頁游標。 | TEXT | YES | — | — | — |
| 8 | `page_number` | 此工作在同一任務分頁中的頁次，從 0 起算。 | INTEGER | NO | 0 | — | — |
| 9 | `task_json` | 執行此項目所需的任務參數 JSON。 | TEXT | NO | '{}' | — | — |
| 10 | `payload_json` | 此項目已取得、供後續彙整與正式寫入使用的結果 JSON。 | TEXT | YES | — | — | — |
| 11 | `status` | 工作狀態：pending 待處理、processing 處理中、done 已完成或 failed 失敗。 | TEXT | NO | 'pending' | — | — |
| 12 | `attempt_count` | 此項目被領取處理的累計次數。 | INTEGER | NO | 0 | — | — |
| 13 | `last_error` | 此項目最近一次處理失敗的錯誤訊息。 | TEXT | YES | — | — | — |
| 14 | `lease_token` | 領取此項目的租約識別碼，用於確認更新操作的擁有權。 | TEXT | YES | — | — | — |
| 15 | `lease_expires_at` | 項目租約到期時間，逾期後可重新領取。 | TEXT | YES | — | — | — |
| 16 | `created_at` | 項目首次建立的時間。 | TEXT | NO | — | — | — |
| 17 | `updated_at` | 項目最後更新的時間。 | TEXT | NO | — | — | — |
| 18 | `completed_at` | 項目完成或失敗結案的時間。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `run_id` | `tdcc_sync_runs` | `id` | NO ACTION | CASCADE |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_tdcc_sync_run_items_claim` | 否 | 否 | `run_id`, `status`, `lease_expires_at`, `created_at` | `CREATE INDEX idx_tdcc_sync_run_items_claim<br>  ON tdcc_sync_run_items (run_id, status, lease_expires_at, created_at)` |
| `idx_tdcc_sync_run_items_account` | 否 | 否 | `run_id`, `account_id`, `task_type`, `page_number` | `CREATE INDEX idx_tdcc_sync_run_items_account<br>  ON tdcc_sync_run_items (run_id, account_id, task_type, page_number)` |

#### DDL

```sql
CREATE TABLE "tdcc_sync_run_items" (
  id TEXT NOT NULL PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES "tdcc_sync_runs" (id) ON DELETE CASCADE,
  task_type TEXT NOT NULL,
  task_key TEXT NOT NULL DEFAULT '',
  account_id TEXT,
  page_cursor TEXT NOT NULL DEFAULT '',
  next_page_cursor TEXT,
  page_number INTEGER NOT NULL DEFAULT 0,
  task_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(task_json)),
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (run_id, task_type, task_key, page_cursor)
)
```

### `tdcc_sync_runs`

> 用途：集保 e 存摺跨 Queue invocation 執行的持久化同步記錄與接續狀態。
> 注意：不同同步 scope 共用同一連接器的有效執行限制；敏感認證與 session 分別加密保存，promoted_at 用於避免重送時重複寫入正式資料。

#### Columns

| 順序 | 欄位 | 意義 | SQLite type | 可為 NULL | 預設值 | PK 順序 | Generated |
| ---: | --- | --- | --- | :---: | --- | ---: | --- |
| 1 | `id` | 此次集保同步執行的識別碼。 | TEXT | NO | — | 1 | — |
| 2 | `connector_id` | 連接器識別碼，固定為 tdcc。 | TEXT | NO | 'tdcc' | — | — |
| 3 | `trigger` | 啟動來源：manual 手動同步或 scheduled 排程同步。 | TEXT | NO | — | — | — |
| 4 | `scope` | 同步範圍：all 全部、investments 持倉、bank 銀行資料或 trades 投資交易。 | TEXT | NO | 'all' | — | — |
| 5 | `sync_job_id` | 對應的 sync_jobs 工作；工作刪除時設為 NULL。 | TEXT | YES | — | — | — |
| 6 | `scheduled_batch_id` | 所屬排程同步批次；手動同步或批次刪除時為 NULL。 | TEXT | YES | — | — | — |
| 7 | `settings_version` | 此次執行使用的連接器設定更新時間，用於檢查設定版本是否仍一致。 | TEXT | YES | — | — | — |
| 8 | `phase` | 目前同步階段：initialize、snapshot、positions、bank、investments、trades、promote 或 finalize。 | TEXT | NO | 'initialize' | — | — |
| 9 | `status` | 同步狀態：queued、initializing、processing、promoting、completed、failed 或 needs_user_action。 | TEXT | NO | 'queued' | — | — |
| 10 | `encrypted_config` | 此次執行保存的加密認證設定。 | TEXT | YES | — | — | — |
| 11 | `encrypted_session` | 此次執行保存的加密外部連線 session。 | TEXT | YES | — | — | — |
| 12 | `session_json` | 舊版原型保留的 session JSON 相容欄位；僅在缺少 encrypted_session 時讀取，現行寫入使用 encrypted_session，不保存明文 token。 | TEXT | YES | — | — | — |
| 13 | `total_item_count` | 此次執行已建立的工作項目總數。 | INTEGER | NO | 0 | — | — |
| 14 | `pending_item_count` | 尚待處理的工作項目數。 | INTEGER | NO | 0 | — | — |
| 15 | `processing_item_count` | 已領取且正在處理的工作項目數。 | INTEGER | NO | 0 | — | — |
| 16 | `done_item_count` | 已完成的工作項目數。 | INTEGER | NO | 0 | — | — |
| 17 | `failed_item_count` | 已標記失敗的工作項目數。 | INTEGER | NO | 0 | — | — |
| 18 | `session_refresh_count` | 此次執行重新建立 session 的累計次數。 | INTEGER | NO | 0 | — | — |
| 19 | `last_error` | 此次執行最近一次失敗或需要使用者處理的錯誤訊息。 | TEXT | YES | — | — | — |
| 20 | `lease_owner` | 目前取得同步執行租約的執行者識別碼。 | TEXT | YES | — | — | — |
| 21 | `lease_expires_at` | 同步執行租約到期時間。 | TEXT | YES | — | — | — |
| 22 | `created_at` | 同步執行記錄建立的時間。 | TEXT | NO | — | — | — |
| 23 | `updated_at` | 同步執行記錄最後更新的時間。 | TEXT | NO | — | — | — |
| 24 | `promoted_at` | 暫存結果成功寫入正式金融資料表的時間。 | TEXT | YES | — | — | — |
| 25 | `completed_at` | 此次同步成功、失敗或需要使用者處理而結案的時間。 | TEXT | YES | — | — | — |

#### Foreign keys

| 欄位 | 參照表 | 參照欄位 | ON UPDATE | ON DELETE |
| --- | --- | --- | --- | --- |
| `scheduled_batch_id` | `scheduled_sync_batches` | `id` | NO ACTION | SET NULL |
| `sync_job_id` | `sync_jobs` | `id` | NO ACTION | SET NULL |

#### Indexes

| Index | Unique | Partial | 欄位 | 定義 |
| --- | :---: | :---: | --- | --- |
| `idx_tdcc_sync_runs_one_active` | 是 | 是 | `connector_id` | `CREATE UNIQUE INDEX idx_tdcc_sync_runs_one_active<br>  ON tdcc_sync_runs (connector_id)<br>  WHERE status IN ('queued', 'initializing', 'processing', 'promoting')` |
| `idx_tdcc_sync_runs_completed` | 否 | 否 | `completed_at` | `CREATE INDEX idx_tdcc_sync_runs_completed<br>  ON tdcc_sync_runs (completed_at DESC)` |

#### DDL

```sql
CREATE TABLE "tdcc_sync_runs" (
  id TEXT NOT NULL PRIMARY KEY,
  connector_id TEXT NOT NULL DEFAULT 'tdcc'
    CHECK (connector_id = 'tdcc'),
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
  scope TEXT NOT NULL DEFAULT 'all'
    CHECK (scope IN ('all', 'investments', 'bank', 'trades')),
  sync_job_id TEXT REFERENCES "sync_jobs" (id) ON DELETE SET NULL,
  scheduled_batch_id TEXT REFERENCES "scheduled_sync_batches" (id) ON DELETE SET NULL,
  settings_version TEXT,
  phase TEXT NOT NULL DEFAULT 'initialize'
    CHECK (phase IN (
      'initialize', 'snapshot', 'positions', 'bank', 'investments',
      'trades', 'promote', 'finalize'
    )),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'initializing', 'processing', 'promoting',
    'completed', 'failed', 'needs_user_action'
  )),
  -- The run retains the encrypted provider state it was initialized with.
  -- It is never exposed in an API response or log.
  encrypted_config TEXT,
  encrypted_session TEXT,
  session_json TEXT CHECK (session_json IS NULL OR json_valid(session_json)),
  total_item_count INTEGER NOT NULL DEFAULT 0,
  pending_item_count INTEGER NOT NULL DEFAULT 0,
  processing_item_count INTEGER NOT NULL DEFAULT 0,
  done_item_count INTEGER NOT NULL DEFAULT 0,
  failed_item_count INTEGER NOT NULL DEFAULT 0,
  session_refresh_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  lease_owner TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  promoted_at TEXT,
  completed_at TEXT
)
```

## Other database objects

| Type | Name | Definition |
| --- | --- | --- |
| trigger | `invalidate_recurring_source` | CREATE TRIGGER invalidate_recurring_source<br>AFTER DELETE ON bank_transactions<br>BEGIN<br>  UPDATE recurring_expense_snapshot<br>  SET token = lower(hex(randomblob(16))),<br>      analyzed_at = CASE WHEN instr(items, json_quote(OLD.id)) > 0 THEN NULL ELSE analyzed_at END;<br>END |
| trigger | `invalidate_results_ai_classifications_delete` | CREATE TRIGGER invalidate_results_ai_classifications_delete<br>AFTER DELETE ON ai_classifications<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (OLD.transaction_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_ai_classifications_insert` | CREATE TRIGGER invalidate_results_ai_classifications_insert<br>AFTER INSERT ON ai_classifications<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (NEW.transaction_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_ai_classifications_update` | CREATE TRIGGER invalidate_results_ai_classifications_update<br>AFTER UPDATE ON ai_classifications<br>WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR<br>      OLD.category_id IS NOT NEW.category_id OR<br>      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL<br>      OR (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (OLD.transaction_id, NEW.transaction_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_bank_account_payment_accounts_delete` | CREATE TRIGGER invalidate_results_bank_account_payment_accounts_delete<br>AFTER DELETE ON bank_account_payment_accounts<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_account_payment_accounts_insert` | CREATE TRIGGER invalidate_results_bank_account_payment_accounts_insert<br>AFTER INSERT ON bank_account_payment_accounts<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_account_payment_accounts_update` | CREATE TRIGGER invalidate_results_bank_account_payment_accounts_update<br>AFTER UPDATE ON bank_account_payment_accounts<br>WHEN (OLD.account_id IS NOT NEW.account_id OR<br>      OLD.payment_account_id IS NOT NEW.payment_account_id)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_accounts_delete` | CREATE TRIGGER invalidate_results_bank_accounts_delete<br>AFTER DELETE ON bank_accounts<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_accounts_insert` | CREATE TRIGGER invalidate_results_bank_accounts_insert<br>AFTER INSERT ON bank_accounts<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_accounts_update` | CREATE TRIGGER invalidate_results_bank_accounts_update<br>AFTER UPDATE ON bank_accounts<br>WHEN (OLD.id IS NOT NEW.id OR<br>      OLD.connector_id IS NOT NEW.connector_id OR<br>      OLD.account_type IS NOT NEW.account_type OR<br>      OLD.currency IS NOT NEW.currency OR<br>      OLD.account_last4 IS NOT NEW.account_last4 OR<br>      OLD.bank_code IS NOT NEW.bank_code OR<br>      OLD.canonical_account_id IS NOT NEW.canonical_account_id OR<br>      OLD.inactive_at IS NOT NEW.inactive_at OR<br>      OLD.source_id IS NOT NEW.source_id OR<br>      OLD.autopay_status IS NOT NEW.autopay_status OR<br>      OLD.autopay_bank_code IS NOT NEW.autopay_bank_code OR<br>      OLD.autopay_account_last4 IS NOT NEW.autopay_account_last4 OR<br>      OLD.autopay_account_source_id IS NOT NEW.autopay_account_source_id)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_balance_snapshots_delete` | CREATE TRIGGER invalidate_results_bank_balance_snapshots_delete<br>AFTER DELETE ON bank_balance_snapshots<br>WHEN EXISTS (SELECT 1 FROM bank_transactions WHERE account_id IN (OLD.account_id) AND status = 'pending' AND matched_transaction_id IS NULL)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,<br>    coalesce(date(OLD.as_of_at), ''))<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_balance_snapshots_insert` | CREATE TRIGGER invalidate_results_bank_balance_snapshots_insert<br>AFTER INSERT ON bank_balance_snapshots<br>WHEN EXISTS (SELECT 1 FROM bank_transactions WHERE account_id IN (NEW.account_id) AND status = 'pending' AND matched_transaction_id IS NULL)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,<br>    coalesce(date(NEW.as_of_at), ''))<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_balance_snapshots_update` | CREATE TRIGGER invalidate_results_bank_balance_snapshots_update<br>AFTER UPDATE ON bank_balance_snapshots<br>WHEN (OLD.account_id IS NOT NEW.account_id OR<br>      OLD.as_of_at IS NOT NEW.as_of_at) AND EXISTS (SELECT 1 FROM bank_transactions WHERE account_id IN (OLD.account_id, NEW.account_id) AND status = 'pending' AND matched_transaction_id IS NULL)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,<br>    coalesce(date(OLD.as_of_at), ''),<br>    coalesce(date(NEW.as_of_at), ''))<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_transaction_preferences_delete` | CREATE TRIGGER invalidate_results_bank_transaction_preferences_delete<br>AFTER DELETE ON bank_transaction_preferences<br>WHEN (OLD.excluded_from_calculation IS NOT NULL)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (OLD.transaction_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_bank_transaction_preferences_insert` | CREATE TRIGGER invalidate_results_bank_transaction_preferences_insert<br>AFTER INSERT ON bank_transaction_preferences<br>WHEN (NEW.excluded_from_calculation IS NOT NULL)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (NEW.transaction_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_bank_transaction_preferences_update` | CREATE TRIGGER invalidate_results_bank_transaction_preferences_update<br>AFTER UPDATE ON bank_transaction_preferences<br>WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR<br>      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation) AND (OLD.excluded_from_calculation IS NOT NULL OR NEW.excluded_from_calculation IS NOT NULL)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL<br>      OR (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (OLD.transaction_id, NEW.transaction_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_bank_transactions_delete` | CREATE TRIGGER invalidate_results_bank_transactions_delete<br>AFTER DELETE ON bank_transactions<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,<br>    coalesce(date(OLD.authorized_at), date(OLD.posted_date), ''))<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_transactions_insert` | CREATE TRIGGER invalidate_results_bank_transactions_insert<br>AFTER INSERT ON bank_transactions<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,<br>    coalesce(date(NEW.authorized_at), date(NEW.posted_date), ''))<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_bank_transactions_update` | CREATE TRIGGER invalidate_results_bank_transactions_update<br>AFTER UPDATE ON bank_transactions<br>WHEN (OLD.id IS NOT NEW.id OR<br>      OLD.connector_id IS NOT NEW.connector_id OR<br>      OLD.account_id IS NOT NEW.account_id OR<br>      OLD.source_id IS NOT NEW.source_id OR<br>      OLD.status IS NOT NEW.status OR<br>      OLD.amount IS NOT NEW.amount OR<br>      OLD.currency IS NOT NEW.currency OR<br>      OLD.description IS NOT NEW.description OR<br>      OLD.counterparty IS NOT NEW.counterparty OR<br>      OLD.posted_date IS NOT NEW.posted_date OR<br>      OLD.authorized_at IS NOT NEW.authorized_at OR<br>      OLD.transfer_peer_id IS NOT NEW.transfer_peer_id OR<br>      OLD.matched_transaction_id IS NOT NEW.matched_transaction_id)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,<br>    coalesce(date(OLD.authorized_at), date(OLD.posted_date), ''),<br>    coalesce(date(NEW.authorized_at), date(NEW.posted_date), ''))<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_classification_overrides_delete` | CREATE TRIGGER invalidate_results_classification_overrides_delete<br>AFTER DELETE ON classification_overrides<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = OLD.target_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (OLD.target_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_classification_overrides_insert` | CREATE TRIGGER invalidate_results_classification_overrides_insert<br>AFTER INSERT ON classification_overrides<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = NEW.target_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (NEW.target_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_classification_overrides_update` | CREATE TRIGGER invalidate_results_classification_overrides_update<br>AFTER UPDATE ON classification_overrides<br>WHEN (OLD.target_id IS NOT NEW.target_id OR<br>      OLD.target_type IS NOT NEW.target_type OR<br>      OLD.category_id IS NOT NEW.category_id)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE<br>    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = OLD.target_id) IS NULL<br>      OR (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))<br>        FROM bank_transactions WHERE id = NEW.target_id) IS NULL<br>    THEN '' ELSE dirty_from END<br>  WHERE id = 1;<br>  INSERT INTO bank_result_dirty_days (day)<br>  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day<br>  FROM bank_transactions WHERE id IN (OLD.target_id, NEW.target_id)<br>    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);<br>END |
| trigger | `invalidate_results_classification_rules_delete` | CREATE TRIGGER invalidate_results_classification_rules_delete<br>AFTER DELETE ON classification_rules<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_classification_rules_insert` | CREATE TRIGGER invalidate_results_classification_rules_insert<br>AFTER INSERT ON classification_rules<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_classification_rules_update` | CREATE TRIGGER invalidate_results_classification_rules_update<br>AFTER UPDATE ON classification_rules<br>WHEN (OLD.id IS NOT NEW.id OR<br>      OLD.category_id IS NOT NEW.category_id OR<br>      OLD.target_type IS NOT NEW.target_type OR<br>      OLD.field IS NOT NEW.field OR<br>      OLD.operator IS NOT NEW.operator OR<br>      OLD.pattern IS NOT NEW.pattern OR<br>      OLD.priority IS NOT NEW.priority OR<br>      OLD.updated_at IS NOT NEW.updated_at OR<br>      OLD.enabled IS NOT NEW.enabled OR<br>      OLD.is_system IS NOT NEW.is_system OR<br>      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_credit_card_bills_delete` | CREATE TRIGGER invalidate_results_credit_card_bills_delete<br>AFTER DELETE ON credit_card_bills<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_credit_card_bills_insert` | CREATE TRIGGER invalidate_results_credit_card_bills_insert<br>AFTER INSERT ON credit_card_bills<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `invalidate_results_credit_card_bills_update` | CREATE TRIGGER invalidate_results_credit_card_bills_update<br>AFTER UPDATE ON credit_card_bills<br>WHEN (OLD.id IS NOT NEW.id OR<br>      OLD.account_id IS NOT NEW.account_id OR<br>      OLD.statement_amount IS NOT NEW.statement_amount OR<br>      OLD.paid_amount IS NOT NEW.paid_amount OR<br>      OLD.currency IS NOT NEW.currency OR<br>      OLD.payment_due_date IS NOT NEW.payment_due_date OR<br>      OLD.statement_closing_date IS NOT NEW.statement_closing_date)<br>BEGIN<br>  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''<br>  WHERE id = 1;<br>END |
| trigger | `prevent_duplicate_recurring_source` | CREATE TRIGGER prevent_duplicate_recurring_source<br>BEFORE INSERT ON manual_recurring_expenses<br>WHEN NEW.transaction_id IS NOT NULL AND EXISTS (<br>  SELECT 1 FROM manual_recurring_expenses WHERE transaction_id = NEW.transaction_id<br>)<br>BEGIN<br>  SELECT RAISE(IGNORE);<br>END |
| trigger | `protect_recurring_source` | CREATE TRIGGER protect_recurring_source<br>BEFORE DELETE ON bank_transactions<br>WHEN OLD.connector_id <> 'manual'<br>  AND EXISTS (SELECT 1 FROM manual_recurring_expenses WHERE transaction_id = OLD.id)<br>BEGIN<br>  SELECT RAISE(ABORT, 'Recurring source must be transferred before deletion');<br>END |
| trigger | `recurring_account_moved` | CREATE TRIGGER recurring_account_moved<br>AFTER UPDATE OF account_id ON bank_transactions<br>WHEN NEW.account_id <> OLD.account_id<br>BEGIN<br>  UPDATE manual_recurring_expenses SET account_id = NEW.account_id WHERE transaction_id = NEW.id;<br>END |
| trigger | `recurring_authorization_posted` | CREATE TRIGGER recurring_authorization_posted<br>AFTER UPDATE OF matched_transaction_id ON bank_transactions<br>WHEN NEW.status = 'pending' AND NEW.matched_transaction_id IS NOT NULL<br>  AND NEW.matched_transaction_id IS NOT OLD.matched_transaction_id<br>BEGIN<br>  UPDATE manual_recurring_expenses<br>  SET transaction_id = NEW.matched_transaction_id,<br>      account_id = (SELECT account_id FROM bank_transactions WHERE id = NEW.matched_transaction_id)<br>  WHERE transaction_id = NEW.id;<br>  UPDATE recurring_expense_snapshot<br>  SET token = lower(hex(randomblob(16))),<br>      analyzed_at = CASE WHEN instr(items, json_quote(OLD.id)) > 0 THEN NULL ELSE analyzed_at END;<br>END |
| trigger | `remove_recurring_bank_account` | CREATE TRIGGER remove_recurring_bank_account<br>AFTER DELETE ON bank_accounts<br>BEGIN<br>  UPDATE recurring_expense_snapshot<br>  SET token = lower(hex(randomblob(16))),<br>      items = CASE WHEN items IS NOT NULL THEN (<br>        SELECT json_group_array(json(value)) FROM json_each(items)<br>        WHERE json_extract(value, '$.accountId') <> OLD.id<br>      ) END;<br>END |

## Migration history

Migration 是 schema 演進的 source of truth；若要了解某欄位的變更原因，請從對應 migration 檔案與 Git history 追查。

- [`0001_initial.sql`](../apps/worker/migrations/0001_initial.sql)
- [`0002_bank_account_credit.sql`](../apps/worker/migrations/0002_bank_account_credit.sql)
- [`0003_sync_jobs.sql`](../apps/worker/migrations/0003_sync_jobs.sql)
- [`0004_sync_job_defaults.sql`](../apps/worker/migrations/0004_sync_job_defaults.sql)
- [`0005_sinopac_sync_job.sql`](../apps/worker/migrations/0005_sinopac_sync_job.sql)
- [`0006_sinopac_app_json_cleanup.sql`](../apps/worker/migrations/0006_sinopac_app_json_cleanup.sql)
- [`0008_default_sync_schedule.sql`](../apps/worker/migrations/0008_default_sync_schedule.sql)
- [`0009_weekly_sync_weekday.sql`](../apps/worker/migrations/0009_weekly_sync_weekday.sql)
- [`0010_bank_transaction_preferences.sql`](../apps/worker/migrations/0010_bank_transaction_preferences.sql)
- [`0011_classification_rule_actions.sql`](../apps/worker/migrations/0011_classification_rule_actions.sql)
- [`0012_sync_staging_and_query_indexes.sql`](../apps/worker/migrations/0012_sync_staging_and_query_indexes.sql)
- [`0013_invoice_transaction_preferences.sql`](../apps/worker/migrations/0013_invoice_transaction_preferences.sql)
- [`0014_bank_transaction_status.sql`](../apps/worker/migrations/0014_bank_transaction_status.sql)
- [`0015_push_notifications.sql`](../apps/worker/migrations/0015_push_notifications.sql)
- [`0016_scheduled_sync_notification_batches.sql`](../apps/worker/migrations/0016_scheduled_sync_notification_batches.sql)
- [`0017_taishin_sync_job.sql`](../apps/worker/migrations/0017_taishin_sync_job.sql)
- [`0018_esun_credit_transaction_signs.sql`](../apps/worker/migrations/0018_esun_credit_transaction_signs.sql)
- [`0019_rename_other_classification.sql`](../apps/worker/migrations/0019_rename_other_classification.sql)
- [`0020_connector_cursor_secret_cleanup.sql`](../apps/worker/migrations/0020_connector_cursor_secret_cleanup.sql)
- [`0021_ctbc_sync_job.sql`](../apps/worker/migrations/0021_ctbc_sync_job.sql)
- [`0023_disable_unconfigured_sync_jobs.sql`](../apps/worker/migrations/0023_disable_unconfigured_sync_jobs.sql)
- [`0024_manual_asset_currency.sql`](../apps/worker/migrations/0024_manual_asset_currency.sql)
- [`0025_bank_time_deposit.sql`](../apps/worker/migrations/0025_bank_time_deposit.sql)
- [`0026_obank_sync_job.sql`](../apps/worker/migrations/0026_obank_sync_job.sql)
- [`0027_scheduled_sync_reports.sql`](../apps/worker/migrations/0027_scheduled_sync_reports.sql)
- [`0028_einvoice_durable_runs.sql`](../apps/worker/migrations/0028_einvoice_durable_runs.sql)
- [`0029_scheduled_sync_manual_recovery.sql`](../apps/worker/migrations/0029_scheduled_sync_manual_recovery.sql)
- [`0030_hncb_sync_job.sql`](../apps/worker/migrations/0030_hncb_sync_job.sql)
- [`0031_tdcc_durable_runs.sql`](../apps/worker/migrations/0031_tdcc_durable_runs.sql)
- [`0032_tdcc_bank_transaction_identity_cleanup.sql`](../apps/worker/migrations/0032_tdcc_bank_transaction_identity_cleanup.sql)
- [`0033_tdcc_stale_identity_cleanup.sql`](../apps/worker/migrations/0033_tdcc_stale_identity_cleanup.sql)
- [`0034_skbank_sync_job.sql`](../apps/worker/migrations/0034_skbank_sync_job.sql)
- [`0035_tdcc_late_identity_reconciliation.sql`](../apps/worker/migrations/0035_tdcc_late_identity_reconciliation.sql)
- [`0036_firstbank_sync_job.sql`](../apps/worker/migrations/0036_firstbank_sync_job.sql)
- [`0037_activity_time_precision.sql`](../apps/worker/migrations/0037_activity_time_precision.sql)
- [`0038_add_default_classification_categories.sql`](../apps/worker/migrations/0038_add_default_classification_categories.sql)
- [`0039_add_default_classification_rules.sql`](../apps/worker/migrations/0039_add_default_classification_rules.sql)
- [`0040_bank_transaction_day_index.sql`](../apps/worker/migrations/0040_bank_transaction_day_index.sql)
- [`0041_time_deposit_lifecycle.sql`](../apps/worker/migrations/0041_time_deposit_lifecycle.sql)
- [`0042_bank_transaction_lifecycle.sql`](../apps/worker/migrations/0042_bank_transaction_lifecycle.sql)
- [`0043_merge_legacy_invoice_duplicates.sql`](../apps/worker/migrations/0043_merge_legacy_invoice_duplicates.sql)
- [`0044_text_primary_keys_not_null.sql`](../apps/worker/migrations/0044_text_primary_keys_not_null.sql)
- [`0045_preference_foreign_keys.sql`](../apps/worker/migrations/0045_preference_foreign_keys.sql)
- [`0046_transaction_self_foreign_keys.sql`](../apps/worker/migrations/0046_transaction_self_foreign_keys.sql)
- [`0047_sync_activity_details.sql`](../apps/worker/migrations/0047_sync_activity_details.sql)
- [`0048_kgibank_sync_job.sql`](../apps/worker/migrations/0048_kgibank_sync_job.sql)
- [`0049_megabank_sync_job.sql`](../apps/worker/migrations/0049_megabank_sync_job.sql)
- [`0050_nextbank_sync_job.sql`](../apps/worker/migrations/0050_nextbank_sync_job.sql)
- [`0051_rakuten_sync_job.sql`](../apps/worker/migrations/0051_rakuten_sync_job.sql)
- [`0052_bank_loan_overview.sql`](../apps/worker/migrations/0052_bank_loan_overview.sql)
- [`0053_scheduled_sync_loan_debt.sql`](../apps/worker/migrations/0053_scheduled_sync_loan_debt.sql)
- [`0054_weekly_sync_days.sql`](../apps/worker/migrations/0054_weekly_sync_days.sql)
- [`0055_personal_loan_category.sql`](../apps/worker/migrations/0055_personal_loan_category.sql)
- [`0056_manual_sync_runs.sql`](../apps/worker/migrations/0056_manual_sync_runs.sql)
- [`0057_sync_job_lock_phase.sql`](../apps/worker/migrations/0057_sync_job_lock_phase.sql)
- [`0058_fubon_sync_job.sql`](../apps/worker/migrations/0058_fubon_sync_job.sql)
- [`0059_reward_donation_categories.sql`](../apps/worker/migrations/0059_reward_donation_categories.sql)
- [`0060_feib_sync_job.sql`](../apps/worker/migrations/0060_feib_sync_job.sql)
- [`0061_ai_classification.sql`](../apps/worker/migrations/0061_ai_classification.sql)
- [`0062_bank_transaction_card.sql`](../apps/worker/migrations/0062_bank_transaction_card.sql)
- [`0063_payment_due_notification.sql`](../apps/worker/migrations/0063_payment_due_notification.sql)
- [`0064_payment_accounts.sql`](../apps/worker/migrations/0064_payment_accounts.sql)
- [`0065_ubot_sync_job.sql`](../apps/worker/migrations/0065_ubot_sync_job.sql)
- [`0066_crypto_asset_type.sql`](../apps/worker/migrations/0066_crypto_asset_type.sql)
- [`0067_binance_max_sync_jobs.sql`](../apps/worker/migrations/0067_binance_max_sync_jobs.sql)
- [`0068_invoice_calculation_exclusion.sql`](../apps/worker/migrations/0068_invoice_calculation_exclusion.sql)
- [`0069_chb_sync_job.sql`](../apps/worker/migrations/0069_chb_sync_job.sql)
- [`0070_align_inherited_sync_schedules.sql`](../apps/worker/migrations/0070_align_inherited_sync_schedules.sql)
- [`0071_bank_transaction_preference_note.sql`](../apps/worker/migrations/0071_bank_transaction_preference_note.sql)
- [`0072_investment_position_identity_and_pnl.sql`](../apps/worker/migrations/0072_investment_position_identity_and_pnl.sql)
- [`0073_sinotrade_sync_job.sql`](../apps/worker/migrations/0073_sinotrade_sync_job.sql)
- [`0074_investment_transaction_realized_pnl.sql`](../apps/worker/migrations/0074_investment_transaction_realized_pnl.sql)
- [`0075_dedupe_superseded_tdcc_report_activity.sql`](../apps/worker/migrations/0075_dedupe_superseded_tdcc_report_activity.sql)
- [`0076_securities_settlement_rule.sql`](../apps/worker/migrations/0076_securities_settlement_rule.sql)
- [`0077_card_payment_exclusion.sql`](../apps/worker/migrations/0077_card_payment_exclusion.sql)
- [`0078_card_payment_received_rule.sql`](../apps/worker/migrations/0078_card_payment_received_rule.sql)
- [`0079_bank_account_transactions_unavailable.sql`](../apps/worker/migrations/0079_bank_account_transactions_unavailable.sql)
- [`0080_investment_keyword_etf_boundary.sql`](../apps/worker/migrations/0080_investment_keyword_etf_boundary.sql)
- [`0081_unify_unbilled_card_posted.sql`](../apps/worker/migrations/0081_unify_unbilled_card_posted.sql)
- [`0082_invoice_matching_rules.sql`](../apps/worker/migrations/0082_invoice_matching_rules.sql)
- [`0083_d1_query_indexes.sql`](../apps/worker/migrations/0083_d1_query_indexes.sql)
- [`0084_sync_debt_balances_complete.sql`](../apps/worker/migrations/0084_sync_debt_balances_complete.sql)
- [`0085_consolidate_esun_credit_account.sql`](../apps/worker/migrations/0085_consolidate_esun_credit_account.sql)
- [`0086_recurring_expenses.sql`](../apps/worker/migrations/0086_recurring_expenses.sql)
- [`0087_recurring_source.sql`](../apps/worker/migrations/0087_recurring_source.sql)
- [`0088_recurring_source_handoff.sql`](../apps/worker/migrations/0088_recurring_source_handoff.sql)
- [`0089_recurring_source_reconciliation.sql`](../apps/worker/migrations/0089_recurring_source_reconciliation.sql)
- [`0090_bank_transaction_results.sql`](../apps/worker/migrations/0090_bank_transaction_results.sql)
- [`0091_merge_legacy_card_transactions.sql`](../apps/worker/migrations/0091_merge_legacy_card_transactions.sql)
- [`0092_prefer_tdcc_for_hncb_deposits.sql`](../apps/worker/migrations/0092_prefer_tdcc_for_hncb_deposits.sql)
- [`0093_bank_result_dirty_days.sql`](../apps/worker/migrations/0093_bank_result_dirty_days.sql)
- [`0094_ai_recurring_merchants.sql`](../apps/worker/migrations/0094_ai_recurring_merchants.sql)
- [`0095_deactivate_unknown_currency_accounts.sql`](../apps/worker/migrations/0095_deactivate_unknown_currency_accounts.sql)
- [`0096_convert_hncb_legacy_card_data.sql`](../apps/worker/migrations/0096_convert_hncb_legacy_card_data.sql)
- [`0097_stop_skbank_schedule.sql`](../apps/worker/migrations/0097_stop_skbank_schedule.sql)
- [`0098_exclude_skbank_transfer.sql`](../apps/worker/migrations/0098_exclude_skbank_transfer.sql)

## 程式碼導覽

- Feature-specific SQL：`apps/worker/src/features/*/repository.ts`
- 共用 D1 能力：`apps/worker/src/db/`
- 共用資料契約：`shared/`
