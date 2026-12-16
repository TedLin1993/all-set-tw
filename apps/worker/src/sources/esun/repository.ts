import {
  MOVE_RECURRING_SOURCE,
  mergeLegacyTransactionStatements,
} from "../../features/sync/transaction-merge";

const ESUN_MAIN_ACCOUNT_ID = "esun:credit:esun:main";

const LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL = `SELECT id
  FROM bank_accounts
  WHERE connector_id = 'esun'
    AND account_type = 'credit'
    AND source_id LIKE 'credit:esun:%'
    AND source_id <> 'credit:esun:main'`;

const ESUN_DUPLICATE_TRANSACTIONS_CTE = `WITH duplicates AS (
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
        (keep.account_id = '${ESUN_MAIN_ACCOUNT_ID}') DESC,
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
conflicts AS (
  SELECT d.new_id FROM duplicates d JOIN manual_recurring_expenses plan ON plan.transaction_id = d.old_id
  WHERE d.new_id IS NOT NULL GROUP BY d.new_id HAVING COUNT(*) > 1
),
merges AS (
  SELECT old_id, new_id FROM duplicates WHERE new_id IS NOT NULL AND old_id <> new_id
    AND new_id NOT IN (SELECT new_id FROM conflicts)
)`;

export function reconcileEsunLifecycleShadowStatements(db: D1Database) {
  const shadowJoin = `canonical.connector_id = shadow.connector_id
      AND canonical.account_id = shadow.account_id
      AND canonical.source_id = replace(
        replace(shadow.source_id, ':已入帳:', ':'),
        ':未入帳:', ':'
      )`;
  const isLifecycleShadow = `shadow.connector_id = 'esun'
      AND (instr(shadow.source_id, ':已入帳:') > 0 OR instr(shadow.source_id, ':未入帳:') > 0)`;
  return mergeLegacyTransactionStatements(
    db,
    `
    SELECT shadow.id AS old_id, canonical.id AS new_id
    FROM bank_transactions shadow
    JOIN bank_transactions canonical ON ${shadowJoin}
    WHERE ${isLifecycleShadow}`,
  );
}

/**
 * 冪等收斂任何殘留的玉山實體卡帳戶（credit:esun:<last4>）至共用主帳戶。
 * 主要處理部署切換窗口（migration 0085 執行後、新版 Worker 上線前）舊版同步
 * 重建的實體卡帳戶與餘額快照，避免資產頁重複計算負債或再次標示資料不完整。
 */
export function reconcileEsunCreditAccountStatements(db: D1Database) {
  const billColumnFill = (column: string) => `${column} = COALESCE(
    ${column},
    (
      SELECT legacy.${column}
      FROM credit_card_bills legacy
      JOIN bank_accounts a ON a.id = legacy.account_id
      WHERE legacy.connector_id = 'esun'
        AND legacy.billing_period = credit_card_bills.billing_period
        AND legacy.id <> credit_card_bills.id
        AND legacy.${column} IS NOT NULL
        AND a.connector_id = 'esun'
        AND a.account_type = 'credit'
        AND a.source_id LIKE 'credit:esun:%'
      ORDER BY legacy.updated_at DESC, legacy.id ASC
      LIMIT 1
    )
  )`;

  return [
    `INSERT OR IGNORE INTO bank_accounts (
      id, connector_id, source_id, institution_name, account_name, account_type,
      currency, credit_limit, autopay_status, autopay_bank_code,
      autopay_account_last4, autopay_account_source_id, raw_payload,
      created_at, updated_at
    )
    SELECT
      '${ESUN_MAIN_ACCOUNT_ID}', 'esun', 'credit:esun:main',
      COALESCE(institution_name, '玉山銀行'), '玉山信用卡', 'credit',
      COALESCE(NULLIF(currency, ''), 'TWD'), credit_limit, autopay_status,
      autopay_bank_code, autopay_account_last4, autopay_account_source_id,
      raw_payload, created_at, updated_at
    FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
    ORDER BY updated_at DESC, id ASC
    LIMIT 1`,
    `UPDATE bank_transactions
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
        SELECT id FROM bank_accounts
        WHERE connector_id = 'esun'
          AND account_type = 'credit'
          AND source_id GLOB 'credit:esun:[0-9][0-9][0-9][0-9]'
      )`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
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
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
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
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
    INSERT OR IGNORE INTO ai_classifications (
      transaction_id, category_id, probability, excluded_from_calculation,
      input_hash, model, created_at, updated_at
    )
    SELECT
      m.new_id, c.category_id, c.probability, c.excluded_from_calculation,
      c.input_hash, c.model, c.created_at, c.updated_at
    FROM merges m
    JOIN ai_classifications c ON c.transaction_id = m.old_id`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE} ${MOVE_RECURRING_SOURCE}`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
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
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
    UPDATE invoice_transaction_preferences
    SET decision = 'separate', transaction_id = NULL
    WHERE transaction_id IN (SELECT old_id FROM merges)`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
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
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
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
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
    DELETE FROM bank_transaction_preferences WHERE transaction_id IN (SELECT old_id FROM merges)`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
    DELETE FROM classification_overrides
    WHERE target_type = 'bank_transaction' AND target_id IN (SELECT old_id FROM merges)`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
    DELETE FROM ai_classifications WHERE transaction_id IN (SELECT old_id FROM merges)`,
    `${ESUN_DUPLICATE_TRANSACTIONS_CTE}
    DELETE FROM bank_transactions WHERE id IN (SELECT old_id FROM merges)`,
    `UPDATE OR IGNORE bank_transactions
    SET account_id = '${ESUN_MAIN_ACCOUNT_ID}'
    WHERE connector_id = 'esun'
      AND account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})`,
    `DELETE FROM bank_balance_snapshots
    WHERE connector_id = 'esun'
      AND account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})
      AND id <> (
        SELECT keep.id
        FROM bank_balance_snapshots keep
        JOIN bank_accounts ka ON ka.id = keep.account_id
        WHERE keep.connector_id = 'esun'
          AND keep.source_id = bank_balance_snapshots.source_id
          AND ka.connector_id = 'esun'
          AND ka.account_type = 'credit'
          AND ka.source_id LIKE 'credit:esun:%'
        ORDER BY (keep.account_id = '${ESUN_MAIN_ACCOUNT_ID}') DESC, keep.as_of_at DESC, keep.updated_at DESC, keep.id ASC
        LIMIT 1
      )`,
    `UPDATE bank_balance_snapshots
    SET account_id = '${ESUN_MAIN_ACCOUNT_ID}'
    WHERE connector_id = 'esun'
      AND account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})`,
    `WITH kept_bills AS (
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
          ORDER BY (keep.account_id = '${ESUN_MAIN_ACCOUNT_ID}') DESC, keep.updated_at DESC, keep.id ASC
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
    WHERE id IN (SELECT id FROM kept_bills)`,
    `DELETE FROM credit_card_bills
    WHERE connector_id = 'esun'
      AND account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})
      AND id <> (
        SELECT keep.id
        FROM credit_card_bills keep
        JOIN bank_accounts ka ON ka.id = keep.account_id
        WHERE keep.connector_id = 'esun'
          AND keep.billing_period = credit_card_bills.billing_period
          AND ka.connector_id = 'esun'
          AND ka.account_type = 'credit'
          AND ka.source_id LIKE 'credit:esun:%'
        ORDER BY (keep.account_id = '${ESUN_MAIN_ACCOUNT_ID}') DESC, keep.updated_at DESC, keep.id ASC
        LIMIT 1
      )`,
    `UPDATE credit_card_bills
    SET account_id = '${ESUN_MAIN_ACCOUNT_ID}'
    WHERE connector_id = 'esun'
      AND account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})`,
    `INSERT OR IGNORE INTO bank_account_payment_accounts (
      account_id, payment_account_id, created_at, updated_at
    )
    SELECT '${ESUN_MAIN_ACCOUNT_ID}', p.payment_account_id, p.created_at, p.updated_at
    FROM bank_account_payment_accounts p
    JOIN bank_accounts a ON a.id = p.account_id
    WHERE a.connector_id = 'esun'
      AND a.account_type = 'credit'
      AND a.source_id LIKE 'credit:esun:%'
      AND a.source_id <> 'credit:esun:main'
      AND EXISTS (SELECT 1 FROM bank_accounts WHERE id = '${ESUN_MAIN_ACCOUNT_ID}')
    ORDER BY p.updated_at DESC, p.account_id ASC
    LIMIT 1`,
    `DELETE FROM bank_account_payment_accounts
    WHERE account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})`,
    `UPDATE bank_accounts
    SET canonical_account_id = '${ESUN_MAIN_ACCOUNT_ID}'
    WHERE canonical_account_id IN (${LEGACY_ESUN_CARD_ACCOUNT_IDS_SQL})`,
    `DELETE FROM bank_accounts
    WHERE connector_id = 'esun'
      AND account_type = 'credit'
      AND source_id LIKE 'credit:esun:%'
      AND source_id <> 'credit:esun:main'
      AND NOT EXISTS (SELECT 1 FROM bank_balance_snapshots WHERE account_id = bank_accounts.id)
      AND NOT EXISTS (SELECT 1 FROM bank_transactions WHERE account_id = bank_accounts.id)
      AND NOT EXISTS (SELECT 1 FROM credit_card_bills WHERE account_id = bank_accounts.id)
      AND NOT EXISTS (SELECT 1 FROM bank_accounts child WHERE child.canonical_account_id = bank_accounts.id)`,
  ].map((statement) => db.prepare(statement));
}
