import { MOVE_RECURRING_SOURCE } from "../../features/sync/transaction-merge";
import { reconcileSingleCardSummaryAccountStatements } from "../../features/sync/card-reconciliation";

export function reconcileHncbSingleCardSummaryAccountStatements(
  db: D1Database,
) {
  return reconcileSingleCardSummaryAccountStatements(db, "hncb");
}

const HNCB_MAIN_ACCOUNT_ID = "hncb:credit:hncb:main";

const LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL = `SELECT id
  FROM bank_accounts
  WHERE connector_id = 'hncb'
    AND account_type = 'credit'
    AND source_id LIKE 'credit:hncb:%'
    AND source_id <> 'credit:hncb:main'`;

const HNCB_DUPLICATE_TRANSACTIONS_CTE = `WITH duplicates AS (
  SELECT
    t.id AS old_id,
    (
      SELECT keep.id
      FROM bank_transactions keep
      JOIN bank_accounts ka ON ka.id = keep.account_id
      WHERE keep.connector_id = 'hncb'
        AND keep.source_id = t.source_id
        AND ka.connector_id = 'hncb'
        AND ka.account_type = 'credit'
        AND ka.source_id LIKE 'credit:hncb:%'
      ORDER BY
        (keep.matched_transaction_id IS NOT NULL) DESC,
        (keep.account_id = '${HNCB_MAIN_ACCOUNT_ID}') DESC,
        keep.updated_at DESC,
        keep.id ASC
      LIMIT 1
    ) AS new_id
  FROM bank_transactions t
  JOIN bank_accounts a ON a.id = t.account_id
  WHERE t.connector_id = 'hncb'
    AND a.connector_id = 'hncb'
    AND a.account_type = 'credit'
    AND a.source_id LIKE 'credit:hncb:%'
),
merges AS (
  SELECT old_id, new_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
)`;

/**
 * 舊網銀 v2 交易序號是銀行列號，App API v3 是同卡同日同額出現序號，
 * 兩者不相容。僅在同卡、同授權日、同簽名金額、同描述的舊／新筆數
 * 完全相等時依序配對合併（唯一性檢查），筆數不等不合併，避免誤刪
 * 真正的同額同日消費。分類、偏好與關聯由 mergeTransactionStatements
 * 移至保留的 v3 交易。
 */
const HNCB_LEGACY_TRANSACTION_MERGES_CTE = `WITH legacy AS (
  SELECT
    t.id,
    COALESCE(t.card_last4, '') AS card_key,
    substr(t.authorized_at, 1, 10) AS day_key,
    t.amount,
    trim(t.description) AS desc_key,
    ROW_NUMBER() OVER (
      PARTITION BY COALESCE(t.card_last4, ''), substr(t.authorized_at, 1, 10),
        t.amount, trim(t.description)
      ORDER BY t.id ASC
    ) AS rn,
    COUNT(*) OVER (
      PARTITION BY COALESCE(t.card_last4, ''), substr(t.authorized_at, 1, 10),
        t.amount, trim(t.description)
    ) AS cnt
  FROM bank_transactions t
  WHERE t.connector_id = 'hncb'
    AND t.source_id LIKE 'hncb:card:tx:v2:%'
),
current_tx AS (
  SELECT
    t.id,
    COALESCE(t.card_last4, '') AS card_key,
    substr(t.authorized_at, 1, 10) AS day_key,
    t.amount,
    trim(t.description) AS desc_key,
    ROW_NUMBER() OVER (
      PARTITION BY COALESCE(t.card_last4, ''), substr(t.authorized_at, 1, 10),
        t.amount, trim(t.description)
      ORDER BY t.id ASC
    ) AS rn,
    COUNT(*) OVER (
      PARTITION BY COALESCE(t.card_last4, ''), substr(t.authorized_at, 1, 10),
        t.amount, trim(t.description)
    ) AS cnt
  FROM bank_transactions t
  WHERE t.connector_id = 'hncb'
    AND t.source_id LIKE 'hncb:card:tx:v3:%'
),
merges AS (
  SELECT l.id AS old_id, c.id AS new_id
  FROM legacy l
  JOIN current_tx c
    ON c.card_key = l.card_key
    AND c.day_key = l.day_key
    AND c.amount = l.amount
    AND c.desc_key = l.desc_key
    AND c.rn = l.rn
    AND c.cnt = l.cnt
)`;

/**
 * 冪等收斂任何殘留的華南實體卡帳戶（credit:hncb:<last4>）至共用主帳戶。
 * 舊版以主要卡末四碼建帳戶（credit:hncb:<last4>），主要卡改變就多一個帳戶；
 * 收斂至歸戶帳戶 credit:hncb:main，避免資產頁重複計算負債。
 */
export function reconcileHncbCreditAccountStatements(db: D1Database) {
  const billColumnFill = (column: string) => `${column} = COALESCE(
    ${column},
    (
      SELECT legacy.${column}
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'hncb'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.${column} IS NOT NULL
        AND a.connector_id = 'hncb'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:hncb:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  )`;

  const mergeTransactionStatements = (cte: string) => [
    `${cte}
    INSERT INTO bank_transaction_preferences (
      transaction_id, excluded_from_calculation, note, created_at, updated_at
    )
    SELECT m.new_id, p.excluded_from_calculation, p.note, p.created_at, p.updated_at
    FROM merges m
    JOIN bank_transaction_preferences p ON p.transaction_id = m.old_id
    WHERE true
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
      updated_at = max(bank_transaction_preferences.updated_at, excluded.updated_at)`,
    `${cte}
    INSERT INTO classification_overrides (
      id, target_type, target_id, category_id, created_at, updated_at
    )
    SELECT
      'override:bank_transaction:' || m.new_id, 'bank_transaction',
      m.new_id, o.category_id, o.created_at, o.updated_at
    FROM merges m
    JOIN classification_overrides o
      ON o.target_type = 'bank_transaction' AND o.target_id = m.old_id
    WHERE true
    ON CONFLICT(target_type, target_id) DO NOTHING`,
    `${cte}
    INSERT OR IGNORE INTO ai_classifications (
      transaction_id, category_id, probability, excluded_from_calculation,
      input_hash, model, created_at, updated_at
    )
    SELECT
      m.new_id, c.category_id, c.probability, c.excluded_from_calculation,
      c.input_hash, c.model, c.created_at, c.updated_at
    FROM merges m
    JOIN ai_classifications c ON c.transaction_id = m.old_id`,
    `${cte} ${MOVE_RECURRING_SOURCE}`,
    `${cte}
    UPDATE invoice_transaction_preferences
    SET transaction_id = (
      SELECT m.new_id FROM merges m WHERE m.old_id = invoice_transaction_preferences.transaction_id
    )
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
      )`,
    `${cte}
    UPDATE invoice_transaction_preferences
    SET decision = 'separate', transaction_id = NULL
    WHERE transaction_id IN (SELECT old_id FROM merges)`,
    `${cte}
    UPDATE bank_transactions
    SET
      transfer_peer_id = CASE
        WHEN transfer_peer_id IN (SELECT old_id FROM merges) THEN (
          SELECT CASE WHEN m.new_id = bank_transactions.id THEN NULL ELSE m.new_id END
          FROM merges m WHERE m.old_id = bank_transactions.transfer_peer_id
        )
        ELSE transfer_peer_id
      END,
      matched_transaction_id = CASE
        WHEN matched_transaction_id IN (SELECT old_id FROM merges) THEN (
          SELECT CASE WHEN m.new_id = bank_transactions.id THEN NULL ELSE m.new_id END
          FROM merges m WHERE m.old_id = bank_transactions.matched_transaction_id
        )
        ELSE matched_transaction_id
      END
    WHERE transfer_peer_id IN (SELECT old_id FROM merges)
       OR matched_transaction_id IN (SELECT old_id FROM merges)`,
    `${cte}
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
    WHERE id IN (SELECT new_id FROM merges)`,
    `${cte}
    DELETE FROM bank_transaction_preferences WHERE transaction_id IN (SELECT old_id FROM merges)`,
    `${cte}
    DELETE FROM classification_overrides
    WHERE target_type = 'bank_transaction' AND target_id IN (SELECT old_id FROM merges)`,
    `${cte}
    DELETE FROM ai_classifications WHERE transaction_id IN (SELECT old_id FROM merges)`,
    `${cte}
    DELETE FROM bank_transactions WHERE id IN (SELECT old_id FROM merges)`,
  ];

  return [
    `INSERT OR IGNORE INTO bank_accounts (
      id, connector_id, source_id, institution_name, account_name, account_type,
      currency, credit_limit, autopay_status, autopay_bank_code,
      autopay_account_last4, autopay_account_source_id, raw_payload,
      created_at, updated_at
    )
    SELECT
      '${HNCB_MAIN_ACCOUNT_ID}', 'hncb', 'credit:hncb:main',
      COALESCE(institution_name, '華南銀行'), '華南信用卡', 'credit',
      COALESCE(NULLIF(currency, ''), 'TWD'), credit_limit, autopay_status,
      autopay_bank_code, autopay_account_last4, autopay_account_source_id,
      raw_payload, created_at, updated_at
    FROM bank_accounts
    WHERE connector_id = 'hncb'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:hncb:%'
      AND source_id <> 'credit:hncb:main'
    ORDER BY updated_at DESC, id ASC
    LIMIT 1`,
    `UPDATE bank_transactions
    SET card_last4 = (
      SELECT substr(a.source_id, 13, 4)
      FROM bank_accounts a
      WHERE a.id = bank_transactions.account_id
        AND a.connector_id = 'hncb'
        AND a.account_type = 'credit'
        AND a.source_id GLOB 'credit:hncb:[0-9][0-9][0-9][0-9]'
    )
    WHERE connector_id = 'hncb'
      AND card_last4 IS NULL
      AND account_id IN (
        SELECT id FROM bank_accounts
        WHERE connector_id = 'hncb'
          AND account_type = 'credit'
          AND source_id GLOB 'credit:hncb:[0-9][0-9][0-9][0-9]'
      )`,
    ...mergeTransactionStatements(HNCB_DUPLICATE_TRANSACTIONS_CTE),
    ...mergeTransactionStatements(HNCB_LEGACY_TRANSACTION_MERGES_CTE),
    `UPDATE bank_transactions
    SET account_id = '${HNCB_MAIN_ACCOUNT_ID}'
    WHERE connector_id = 'hncb'
      AND account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})`,
    `DELETE FROM bank_balance_snapshots
    WHERE connector_id = 'hncb'
      AND account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})
      AND id <> (
        SELECT keep.id
        FROM bank_balance_snapshots keep
        JOIN bank_accounts ka ON ka.id = keep.account_id
        WHERE keep.connector_id = 'hncb'
          AND keep.source_id = bank_balance_snapshots.source_id
          AND ka.connector_id = 'hncb'
          AND ka.account_type = 'credit'
          AND ka.source_id LIKE 'credit:hncb:%'
        ORDER BY (keep.account_id = '${HNCB_MAIN_ACCOUNT_ID}') DESC, keep.as_of_at DESC, keep.updated_at DESC, keep.id ASC
        LIMIT 1
      )`,
    `UPDATE bank_balance_snapshots
    SET account_id = '${HNCB_MAIN_ACCOUNT_ID}'
    WHERE connector_id = 'hncb'
      AND account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})`,
    `WITH kept_bills AS (
      SELECT b.id
      FROM credit_card_bills b
      JOIN bank_accounts a ON a.id = b.account_id
      WHERE b.connector_id = 'hncb'
        AND a.connector_id = 'hncb'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:hncb:%'
        AND b.id = (
          SELECT keep.id
          FROM credit_card_bills keep
          JOIN bank_accounts ka ON ka.id = keep.account_id
          WHERE keep.connector_id = 'hncb'
            AND keep.billing_period = b.billing_period
            AND ka.connector_id = 'hncb'
            AND ka.account_type = 'credit'
            AND ka.source_id LIKE 'credit:hncb:%'
          ORDER BY (keep.account_id = '${HNCB_MAIN_ACCOUNT_ID}') DESC, keep.updated_at DESC, keep.id ASC
          LIMIT 1
        )
    )
    UPDATE credit_card_bills
    SET
      ${billColumnFill("statement_amount")},
      ${billColumnFill("minimum_payment")},
      ${billColumnFill("paid_amount")},
      ${billColumnFill("payment_due_date")},
      ${billColumnFill("statement_closing_date")},
      is_paid = CASE
        WHEN is_paid = 1 THEN 1
        WHEN EXISTS (
          SELECT 1
          FROM credit_card_bills legacy
          JOIN bank_accounts a ON a.id = legacy.account_id
          WHERE legacy.connector_id = 'hncb'
            AND legacy.billing_period = credit_card_bills.billing_period
            AND legacy.id <> credit_card_bills.id
            AND legacy.is_paid = 1
            AND a.connector_id = 'hncb'
            AND a.account_type = 'credit'
            AND a.source_id LIKE 'credit:hncb:%'
        ) THEN 1
        ELSE COALESCE(
          is_paid,
          (
            SELECT legacy.is_paid
            FROM credit_card_bills legacy
            JOIN bank_accounts a ON a.id = legacy.account_id
            WHERE legacy.connector_id = 'hncb'
              AND legacy.billing_period = credit_card_bills.billing_period
              AND legacy.id <> credit_card_bills.id
              AND legacy.is_paid IS NOT NULL
              AND a.connector_id = 'hncb'
              AND a.account_type = 'credit'
              AND a.source_id LIKE 'credit:hncb:%'
            ORDER BY legacy.updated_at DESC, legacy.id ASC
            LIMIT 1
          )
        )
      END
    WHERE id IN (SELECT id FROM kept_bills)`,
    `DELETE FROM credit_card_bills
    WHERE connector_id = 'hncb'
      AND account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})
      AND id <> (
        SELECT keep.id
        FROM credit_card_bills keep
        JOIN bank_accounts ka ON ka.id = keep.account_id
        WHERE keep.connector_id = 'hncb'
          AND keep.billing_period = credit_card_bills.billing_period
          AND ka.connector_id = 'hncb'
          AND ka.account_type = 'credit'
          AND ka.source_id LIKE 'credit:hncb:%'
        ORDER BY (keep.account_id = '${HNCB_MAIN_ACCOUNT_ID}') DESC, keep.updated_at DESC, keep.id ASC
        LIMIT 1
      )`,
    `UPDATE credit_card_bills
    SET account_id = '${HNCB_MAIN_ACCOUNT_ID}'
    WHERE connector_id = 'hncb'
      AND account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})`,
    `INSERT OR IGNORE INTO bank_account_payment_accounts (
      account_id, payment_account_id, created_at, updated_at
    )
    SELECT '${HNCB_MAIN_ACCOUNT_ID}', p.payment_account_id, p.created_at, p.updated_at
    FROM bank_account_payment_accounts p
    JOIN bank_accounts a ON a.id = p.account_id
    WHERE a.connector_id = 'hncb'
      AND a.account_type = 'credit'
      AND a.source_id LIKE 'credit:hncb:%'
      AND a.source_id <> 'credit:hncb:main'
      AND EXISTS (SELECT 1 FROM bank_accounts WHERE id = '${HNCB_MAIN_ACCOUNT_ID}')
    ORDER BY p.updated_at DESC, p.account_id ASC
    LIMIT 1`,
    `DELETE FROM bank_account_payment_accounts
    WHERE account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})`,
    `UPDATE recurring_expense_preferences
    SET account_id = '${HNCB_MAIN_ACCOUNT_ID}'
    WHERE account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})
      AND EXISTS (SELECT 1 FROM bank_accounts WHERE id = '${HNCB_MAIN_ACCOUNT_ID}')`,
    `UPDATE manual_recurring_expenses
    SET account_id = '${HNCB_MAIN_ACCOUNT_ID}'
    WHERE account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})
      AND EXISTS (SELECT 1 FROM bank_accounts WHERE id = '${HNCB_MAIN_ACCOUNT_ID}')`,
    `UPDATE bank_accounts
    SET canonical_account_id = '${HNCB_MAIN_ACCOUNT_ID}'
    WHERE canonical_account_id IN (${LEGACY_HNCB_CARD_ACCOUNT_IDS_SQL})`,
    `DELETE FROM bank_accounts
    WHERE connector_id = 'hncb'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:hncb:%'
      AND source_id <> 'credit:hncb:main'
      AND NOT EXISTS (SELECT 1 FROM bank_balance_snapshots WHERE account_id = bank_accounts.id)
      AND NOT EXISTS (SELECT 1 FROM bank_transactions WHERE account_id = bank_accounts.id)
      AND NOT EXISTS (SELECT 1 FROM credit_card_bills WHERE account_id = bank_accounts.id)
      AND NOT EXISTS (SELECT 1 FROM bank_accounts child WHERE child.canonical_account_id = bank_accounts.id)`,
  ].map((statement) => db.prepare(statement));
}
