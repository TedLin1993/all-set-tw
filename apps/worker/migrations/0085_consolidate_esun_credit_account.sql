-- 將玉山信用卡的各實體卡帳戶（credit:esun:<last4>）收斂至單一共用帳戶 credit:esun:main，
-- 並補上既有交易的 card_last4，與其他合併帳單銀行維持一致。

-- 1. 若已有玉山實體卡帳戶但尚未建立共用主帳戶（例如原單卡使用者），建立 credit:esun:main。
INSERT OR IGNORE INTO bank_accounts (
  id,
  connector_id,
  source_id,
  institution_name,
  account_name,
  account_type,
  currency,
  credit_limit,
  autopay_status,
  autopay_bank_code,
  autopay_account_last4,
  autopay_account_source_id,
  raw_payload,
  created_at,
  updated_at
)
SELECT
  'esun:credit:esun:main',
  'esun',
  'credit:esun:main',
  COALESCE(institution_name, '玉山銀行'),
  '玉山信用卡',
  'credit',
  COALESCE(NULLIF(currency, ''), 'TWD'),
  credit_limit,
  autopay_status,
  autopay_bank_code,
  autopay_account_last4,
  autopay_account_source_id,
  raw_payload,
  created_at,
  updated_at
FROM bank_accounts
WHERE connector_id = 'esun'
  AND account_type = 'credit'
  AND source_id LIKE 'credit:esun:%'
  AND source_id <> 'credit:esun:main'
ORDER BY updated_at DESC, id ASC
LIMIT 1;

-- 2. 確保玉山共用主帳戶名稱固定為「玉山信用卡」。
UPDATE bank_accounts
SET account_name = '玉山信用卡'
WHERE id = 'esun:credit:esun:main'
  AND connector_id = 'esun'
  AND account_type = 'credit';

-- 3. 為玉山實體卡帳戶上的既有交易補上 card_last4。
UPDATE bank_transactions
SET card_last4 = (
  SELECT substr(a.source_id, 13, 4)
  FROM bank_accounts a
  WHERE a.id = bank_transactions.account_id
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id GLOB 'credit:esun:[0-9][0-9][0-9][0-9]'
)
WHERE connector_id = 'esun'
  AND card_last4 IS NULL
  AND account_id IN (
    SELECT id
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id GLOB 'credit:esun:[0-9][0-9][0-9][0-9]'
  );

-- 4. 若跨帳戶存在相同 source_id 的玉山信用卡交易，優先保留已建立授權配對（其次主帳戶、較新列）者，
--    移轉偏好、卡別與外部參照後刪除重複列，避免遺失配對或觸發 matched_transaction_id 唯一約束衝突。
WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
)
INSERT INTO bank_transaction_preferences (
  transaction_id,
  excluded_from_calculation,
  note,
  created_at,
  updated_at
)
SELECT d.new_id, p.excluded_from_calculation, p.note, p.created_at, p.updated_at
FROM duplicates d
JOIN bank_transaction_preferences p ON p.transaction_id = d.old_id
WHERE d.new_id IS NOT NULL AND d.old_id <> d.new_id
ON CONFLICT(transaction_id) DO UPDATE SET
  excluded_from_calculation = COALESCE(
    bank_transaction_preferences.excluded_from_calculation,
    excluded.excluded_from_calculation
  ),
  note = CASE
    WHEN bank_transaction_preferences.note IS NULL THEN excluded.note
    WHEN excluded.note IS NULL OR excluded.note = bank_transaction_preferences.note
      THEN bank_transaction_preferences.note
    ELSE bank_transaction_preferences.note || char(10) || excluded.note
  END,
  updated_at = max(bank_transaction_preferences.updated_at, excluded.updated_at);

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
)
INSERT INTO classification_overrides (
  id,
  target_type,
  target_id,
  category_id,
  created_at,
  updated_at
)
SELECT
  'override:bank_transaction:' || d.new_id,
  'bank_transaction',
  d.new_id,
  o.category_id,
  o.created_at,
  o.updated_at
FROM duplicates d
JOIN classification_overrides o
  ON o.target_type = 'bank_transaction' AND o.target_id = d.old_id
WHERE d.new_id IS NOT NULL AND d.old_id <> d.new_id
ON CONFLICT(target_type, target_id) DO NOTHING;

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
)
INSERT OR IGNORE INTO ai_classifications (
  transaction_id,
  category_id,
  probability,
  excluded_from_calculation,
  input_hash,
  model,
  created_at,
  updated_at
)
SELECT
  d.new_id,
  c.category_id,
  c.probability,
  c.excluded_from_calculation,
  c.input_hash,
  c.model,
  c.created_at,
  c.updated_at
FROM duplicates d
JOIN ai_classifications c ON c.transaction_id = d.old_id
WHERE d.new_id IS NOT NULL AND d.old_id <> d.new_id;

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id, new_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
UPDATE invoice_transaction_preferences
SET transaction_id = (SELECT m.new_id FROM merges m WHERE m.old_id = invoice_transaction_preferences.transaction_id)
WHERE transaction_id IN (SELECT old_id FROM merges)
  AND (
    decision <> 'linked'
    OR (
      NOT EXISTS (
        SELECT 1
        FROM invoice_transaction_preferences existing
        JOIN merges m ON m.new_id = existing.transaction_id
        WHERE existing.decision = 'linked'
          AND m.old_id = invoice_transaction_preferences.transaction_id
      )
      AND (
        SELECT COUNT(*)
        FROM invoice_transaction_preferences peer
        JOIN merges m ON m.old_id = peer.transaction_id
        WHERE peer.decision = 'linked'
          AND m.new_id = (
            SELECT m2.new_id FROM merges m2 WHERE m2.old_id = invoice_transaction_preferences.transaction_id
          )
      ) = 1
    )
  );

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id, new_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
UPDATE invoice_transaction_preferences
SET decision = 'separate', transaction_id = NULL
WHERE transaction_id IN (SELECT old_id FROM merges);

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id, new_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
UPDATE bank_transactions
SET
  transfer_peer_id = CASE
    WHEN transfer_peer_id IN (SELECT old_id FROM merges) THEN (
      SELECT CASE WHEN m.new_id = bank_transactions.id THEN NULL ELSE m.new_id END
      FROM merges m
      WHERE m.old_id = bank_transactions.transfer_peer_id
    )
    ELSE transfer_peer_id
  END,
  matched_transaction_id = CASE
    WHEN matched_transaction_id IN (SELECT old_id FROM merges) THEN (
      SELECT CASE WHEN m.new_id = bank_transactions.id THEN NULL ELSE m.new_id END
      FROM merges m
      WHERE m.old_id = bank_transactions.matched_transaction_id
    )
    ELSE matched_transaction_id
  END
WHERE transfer_peer_id IN (SELECT old_id FROM merges)
   OR matched_transaction_id IN (SELECT old_id FROM merges);

-- 4b. 刪除重複列前，將舊列的已知卡別移轉至保留列。
WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id, new_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
UPDATE bank_transactions
SET card_last4 = COALESCE(
  card_last4,
  (
    SELECT old.card_last4
    FROM merges m
    JOIN bank_transactions old ON old.id = m.old_id
    WHERE m.new_id = bank_transactions.id
      AND old.card_last4 IS NOT NULL
    ORDER BY old.updated_at DESC, old.id ASC
    LIMIT 1
  )
)
WHERE id IN (SELECT new_id FROM merges);

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
DELETE FROM bank_transaction_preferences
WHERE transaction_id IN (SELECT old_id FROM merges);

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
DELETE FROM classification_overrides
WHERE target_type = 'bank_transaction'
  AND target_id IN (SELECT old_id FROM merges);

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
DELETE FROM ai_classifications
WHERE transaction_id IN (SELECT old_id FROM merges);

WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = 'esun:credit:esun:main') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
),
merges AS (
  SELECT old_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)
DELETE FROM bank_transactions
WHERE id IN (SELECT old_id FROM merges);

-- 5. 將剩餘玉山實體卡交易全部移入共用主帳戶（保留原 id 與所有外鍵關聯）。
UPDATE bank_transactions
SET account_id = 'esun:credit:esun:main'
WHERE connector_id = 'esun'
  AND account_id IN (
    SELECT id
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
  );

-- 6. 合併玉山實體卡餘額快照至共用主帳戶，先移除同 source_id 的重複快照。
DELETE FROM bank_balance_snapshots
WHERE connector_id = 'esun'
  AND account_id IN (
    SELECT id
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
  )
  AND id <> (
    SELECT keep.id
    FROM bank_balance_snapshots keep
    JOIN bank_accounts ka ON ka.id = keep.account_id
    WHERE keep.connector_id = 'esun'
      AND keep.source_id = bank_balance_snapshots.source_id
      AND ka.connector_id = 'esun'
      AND ka.account_type = 'credit'
      AND ka.source_id LIKE 'credit:esun:%'
    ORDER BY (keep.account_id = 'esun:credit:esun:main') DESC, keep.as_of_at DESC, keep.updated_at DESC, keep.id ASC
    LIMIT 1
  );

UPDATE bank_balance_snapshots
SET account_id = 'esun:credit:esun:main'
WHERE connector_id = 'esun'
  AND account_id IN (
    SELECT id
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
  );

-- 7. 合併玉山實體卡帳單至共用主帳戶：先選出每期保留列（主帳戶優先，其次較新列），從同期其他列補齊缺欄與已繳狀態，再移除重複期別。
WITH kept_bills AS (
  SELECT b.id
  FROM credit_card_bills b
  JOIN bank_accounts a ON a.id = b.account_id
  WHERE b.connector_id = 'esun'
    AND a.connector_id = 'esun'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:esun:%'
    AND b.id = (
      SELECT keep.id
      FROM credit_card_bills keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'esun'
        AND keep.billing_period = b.billing_period
        AND ka.connector_id = 'esun'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:esun:%'
      ORDER BY (keep.account_id = 'esun:credit:esun:main') DESC, keep.updated_at DESC, keep.id ASC
      LIMIT 1
    )
)
UPDATE credit_card_bills
SET
  statement_amount = COALESCE(
    statement_amount,
    (
      SELECT legacy.statement_amount
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.statement_amount IS NOT NULL
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  ),
  minimum_payment = COALESCE(
    minimum_payment,
    (
      SELECT legacy.minimum_payment
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.minimum_payment IS NOT NULL
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  ),
  paid_amount = COALESCE(
    paid_amount,
    (
      SELECT legacy.paid_amount
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.paid_amount IS NOT NULL
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  ),
  payment_due_date = COALESCE(
    payment_due_date,
    (
      SELECT legacy.payment_due_date
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.payment_due_date IS NOT NULL
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  ),
  statement_closing_date = COALESCE(
    statement_closing_date,
    (
      SELECT legacy.statement_closing_date
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.statement_closing_date IS NOT NULL
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  ),
  is_paid = CASE
    WHEN is_paid = 1 THEN 1
    WHEN EXISTS (
      SELECT 1
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.is_paid = 1
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
    ) THEN 1
    ELSE COALESCE(
      is_paid,
      (
        SELECT legacy.is_paid
        FROM credit_card_bills legacy
        JOIN bank_accounts a ON a.id = legacy.account_id
        WHERE legacy.connector_id = 'esun'
          AND legacy.billing_period = credit_card_bills.billing_period
          AND legacy.id <> credit_card_bills.id
          AND legacy.is_paid IS NOT NULL
          AND a.connector_id = 'esun'
          AND a.account_type = 'credit'
          AND a.source_id LIKE 'credit:esun:%'
        ORDER BY legacy.updated_at DESC, legacy.id ASC
        LIMIT 1
      )
    )
  END
WHERE id IN (SELECT id FROM kept_bills);

DELETE FROM credit_card_bills
WHERE connector_id = 'esun'
  AND account_id IN (
    SELECT id
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
  )
  AND id <> (
    SELECT keep.id
    FROM credit_card_bills keep
    JOIN bank_accounts ka ON ka.id = keep.account_id
    WHERE keep.connector_id = 'esun'
      AND keep.billing_period = credit_card_bills.billing_period
      AND ka.connector_id = 'esun'
      AND ka.account_type = 'credit'
      AND ka.source_id LIKE 'credit:esun:%'
    ORDER BY (keep.account_id = 'esun:credit:esun:main') DESC, keep.updated_at DESC, keep.id ASC
    LIMIT 1
  );

UPDATE credit_card_bills
SET account_id = 'esun:credit:esun:main'
WHERE connector_id = 'esun'
  AND account_id IN (
    SELECT id
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
  );

-- 8. 若手動扣款帳戶原本設定在實體卡帳戶且主帳戶尚未設定，移轉至共用主帳戶。
INSERT OR IGNORE INTO bank_account_payment_accounts (
  account_id,
  payment_account_id,
  created_at,
  updated_at
)
SELECT
  'esun:credit:esun:main',
  p.payment_account_id,
  p.created_at,
  p.updated_at
FROM bank_account_payment_accounts p
JOIN bank_accounts a ON a.id = p.account_id
WHERE a.connector_id = 'esun'
  AND a.account_type = 'credit'
  AND a.source_id LIKE 'credit:esun:%'
  AND a.source_id <> 'credit:esun:main'
  AND EXISTS (SELECT 1 FROM bank_accounts WHERE id = 'esun:credit:esun:main')
ORDER BY p.updated_at DESC, p.account_id ASC
LIMIT 1;

DELETE FROM bank_account_payment_accounts
WHERE account_id IN (
  SELECT id
  FROM bank_accounts
  WHERE connector_id = 'esun'
    AND account_type = 'credit'
    AND source_id LIKE 'credit:esun:%'
    AND source_id <> 'credit:esun:main'
);

-- 9. 改寫指向舊實體卡帳戶的 canonical_account_id 並刪除已清空的實體卡帳戶。
UPDATE bank_accounts
SET canonical_account_id = 'esun:credit:esun:main'
WHERE canonical_account_id IN (
  SELECT id
  FROM bank_accounts
  WHERE connector_id = 'esun'
    AND account_type = 'credit'
    AND source_id LIKE 'credit:esun:%'
    AND source_id <> 'credit:esun:main'
);

DELETE FROM bank_accounts
WHERE connector_id = 'esun'
  AND account_type = 'credit'
  AND source_id LIKE 'credit:esun:%'
  AND source_id <> 'credit:esun:main'
  AND NOT EXISTS (
    SELECT 1 FROM bank_balance_snapshots WHERE account_id = bank_accounts.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM bank_transactions WHERE account_id = bank_accounts.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM credit_card_bills WHERE account_id = bank_accounts.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM bank_accounts child WHERE child.canonical_account_id = bank_accounts.id
  );
