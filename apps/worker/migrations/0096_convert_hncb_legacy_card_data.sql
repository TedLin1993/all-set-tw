-- 華南改用 App API 前留下的信用卡資料，一次轉成新格式，同步只需處理新資料。

-- 1. 各實體卡帳戶（credit:hncb:<末四碼>）併入共用主帳戶 credit:hncb:main。
INSERT OR IGNORE INTO bank_accounts (
  id, connector_id, source_id, institution_name, account_name, account_type,
  currency, credit_limit, autopay_status, autopay_bank_code,
  autopay_account_last4, autopay_account_source_id, raw_payload,
  created_at, updated_at
)
SELECT
  'hncb:credit:hncb:main', 'hncb', 'credit:hncb:main',
  COALESCE(institution_name, '華南銀行'), '華南信用卡', 'credit',
  COALESCE(NULLIF(currency, ''), 'TWD'), credit_limit, autopay_status,
  autopay_bank_code, autopay_account_last4, autopay_account_source_id,
  raw_payload, created_at, updated_at
FROM bank_accounts
WHERE connector_id = 'hncb' AND account_type = 'credit'
  AND source_id LIKE 'credit:hncb:%' AND source_id <> 'credit:hncb:main'
ORDER BY updated_at DESC, id
LIMIT 1;

CREATE TABLE _hncb_accounts_0096 (id TEXT PRIMARY KEY, card TEXT);
INSERT INTO _hncb_accounts_0096
SELECT id,
  CASE WHEN source_id GLOB 'credit:hncb:[0-9][0-9][0-9][0-9]' THEN substr(source_id, 13) END
FROM bank_accounts
WHERE connector_id = 'hncb' AND account_type = 'credit'
  AND source_id LIKE 'credit:hncb:%' AND source_id <> 'credit:hncb:main';

-- 舊交易的卡號取自識別碼，識別碼沒有時取自原本所屬的實體卡帳戶。
UPDATE bank_transactions SET card_last4 = CASE
    WHEN source_id GLOB 'hncb:card:tx:v2:[0-9][0-9][0-9][0-9]:*' THEN substr(source_id, 17, 4)
    ELSE (SELECT card FROM _hncb_accounts_0096 WHERE id = account_id) END
WHERE connector_id = 'hncb' AND card_last4 IS NULL
  AND source_id LIKE 'hncb:card:tx:v2:%';

-- 主帳戶已有相同識別碼的列時略過，該列與所屬帳戶保留原樣。
UPDATE OR IGNORE bank_transactions SET account_id = 'hncb:credit:hncb:main'
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096);
UPDATE OR IGNORE bank_balance_snapshots SET account_id = 'hncb:credit:hncb:main'
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096);

-- 主要卡改變時，同一期帳單會存在不同帳戶，保留最後更新的一筆。
DELETE FROM credit_card_bills WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (
      PARTITION BY billing_period ORDER BY updated_at DESC, id
    ) AS position
    FROM credit_card_bills
    WHERE account_id = 'hncb:credit:hncb:main'
      OR account_id IN (SELECT id FROM _hncb_accounts_0096)
  ) WHERE position > 1
);
UPDATE credit_card_bills SET account_id = 'hncb:credit:hncb:main'
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096);

INSERT OR IGNORE INTO bank_account_payment_accounts (
  account_id, payment_account_id, created_at, updated_at
)
SELECT 'hncb:credit:hncb:main', payment_account_id, created_at, updated_at
FROM bank_account_payment_accounts
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096)
ORDER BY updated_at DESC, account_id
LIMIT 1;
DELETE FROM bank_account_payment_accounts
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096);
UPDATE recurring_expense_preferences SET account_id = 'hncb:credit:hncb:main'
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096);
UPDATE manual_recurring_expenses SET account_id = 'hncb:credit:hncb:main'
WHERE account_id IN (SELECT id FROM _hncb_accounts_0096);
UPDATE bank_accounts SET canonical_account_id = 'hncb:credit:hncb:main'
WHERE canonical_account_id IN (SELECT id FROM _hncb_accounts_0096);
-- 刪除帳戶的 trigger 會移除該帳戶的定期支出分析結果，先標記為須重新分析。
UPDATE recurring_expense_snapshot
SET analyzed_at = NULL, token = lower(hex(randomblob(16)))
WHERE EXISTS (
  SELECT 1 FROM _hncb_accounts_0096 WHERE instr(items, json_quote(id)) > 0
);
DELETE FROM bank_accounts
WHERE id IN (SELECT id FROM _hncb_accounts_0096)
  AND NOT EXISTS (SELECT 1 FROM bank_transactions WHERE account_id = bank_accounts.id)
  AND NOT EXISTS (SELECT 1 FROM bank_balance_snapshots WHERE account_id = bank_accounts.id);
DROP TABLE _hncb_accounts_0096;

-- 2. 未出帳的舊交易（v2）改用新格式識別碼，下次同步更新同一筆。
--    新格式的序號在同卡、同日、同額、同方向內從 0 遞增。
CREATE TABLE _hncb_renames_0096 (
  old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL UNIQUE, source_id TEXT NOT NULL
);
INSERT INTO _hncb_renames_0096
WITH unbilled AS (
  SELECT id, source_id, amount > 0 AS credit,
    'hncb:card:tx:v3:' || COALESCE(card_last4, 'main') || substr(source_id, 21, 12)
      || substr(source_id, 33, instr(substr(source_id, 33), ':')) || 'unbilled:' AS base
  FROM bank_transactions
  WHERE account_id = 'hncb:credit:hncb:main'
    AND source_id LIKE 'hncb:card:tx:v2:____:____-__-__:%:%'
    AND status = 'posted' AND matched_transaction_id IS NULL
    AND CASE WHEN json_valid(raw_payload) THEN raw_payload ->> '$.unbilled' END = 1
), renamed AS (
  SELECT id, base || (row_number() OVER (
      PARTITION BY base, credit ORDER BY length(source_id), source_id
    ) - 1) || CASE WHEN credit THEN ':credit' ELSE '' END AS source_id
  FROM unbilled
)
SELECT id, 'hncb:credit:hncb:main:' || source_id, source_id
FROM renamed
WHERE NOT EXISTS (
  SELECT 1 FROM bank_transactions t
  WHERE t.connector_id = 'hncb' AND t.source_id = renamed.source_id
);

PRAGMA defer_foreign_keys = true;
UPDATE bank_transactions SET id = r.new_id, source_id = r.source_id
FROM _hncb_renames_0096 r WHERE bank_transactions.id = r.old_id;
UPDATE bank_transactions SET transfer_peer_id = r.new_id
FROM _hncb_renames_0096 r WHERE transfer_peer_id = r.old_id;
UPDATE bank_transactions SET matched_transaction_id = r.new_id
FROM _hncb_renames_0096 r WHERE matched_transaction_id = r.old_id;
UPDATE bank_transaction_preferences SET transaction_id = r.new_id
FROM _hncb_renames_0096 r WHERE transaction_id = r.old_id;
UPDATE invoice_transaction_preferences SET transaction_id = r.new_id
FROM _hncb_renames_0096 r WHERE transaction_id = r.old_id;
UPDATE ai_classifications SET transaction_id = r.new_id
FROM _hncb_renames_0096 r WHERE transaction_id = r.old_id;
UPDATE manual_recurring_expenses SET transaction_id = r.new_id
FROM _hncb_renames_0096 r WHERE transaction_id = r.old_id;
UPDATE classification_overrides
SET id = 'override:bank_transaction:' || r.new_id, target_id = r.new_id
FROM _hncb_renames_0096 r WHERE target_type = 'bank_transaction' AND target_id = r.old_id;
-- 分類與配對結果是衍生資料，更名已觸發重算，直接清掉舊識別碼的結果。
DELETE FROM bank_transaction_results
WHERE transaction_id IN (SELECT old_id FROM _hncb_renames_0096);
DELETE FROM bank_transaction_matches
WHERE transaction_id IN (SELECT old_id FROM _hncb_renames_0096)
  OR peer_transaction_id IN (SELECT old_id FROM _hncb_renames_0096);
-- 定期支出分析結果內含交易識別碼，更名後須重新分析。
UPDATE recurring_expense_snapshot
SET analyzed_at = NULL, token = lower(hex(randomblob(16)))
WHERE EXISTS (
  SELECT 1 FROM _hncb_renames_0096 WHERE instr(items, json_quote(old_id)) > 0
);
DROP TABLE _hncb_renames_0096;

-- 3. 已出帳的舊交易沒有記錄期別，無法直接換成新識別碼。標成未出帳後，
--    下次同步取得該期帳單時，由既有的結帳合併流程接到新交易並移轉使用者設定。
UPDATE bank_transactions
SET raw_payload = CASE
  WHEN json_valid(raw_payload) AND json_type(raw_payload) = 'object'
    THEN json_set(raw_payload, '$.unbilled', json('true'))
  ELSE json_object('unbilled', json('true'))
END
WHERE account_id = 'hncb:credit:hncb:main'
  AND source_id LIKE 'hncb:card:tx:v2:%'
  AND status = 'posted' AND matched_transaction_id IS NULL;
