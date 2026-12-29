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
 * 舊版交易合併的本次同步證據：只有本次確實取得的清單才能作為合併
 * 依據。帳單期別為本次取得的帳單；未出帳須確認完整。未提供證據時
 * 不合併任何舊版交易（保留原交易，下次取得清單時再合併）。
 */
export type HncbLegacyMergeContext = {
  fetchedBillPeriods?: readonly string[];
  unbilledComplete?: boolean;
};

/**
 * 描述正規化 SQL：全形空白／NBSP／tab 等換成一般空白，連續空白縮一格。
 */
function normalizedDescriptionSql(column: string): string {
  let expr = `trim(${column})`;
  for (const code of [12288, 160, 9, 10, 13]) {
    expr = `replace(${expr}, char(${code}), ' ')`;
  }
  // 連續空白逐次減半，5 次可縮掉 32 格以內的連續空白。
  for (let i = 0; i < 5; i += 1) {
    expr = `replace(${expr}, '  ', ' ')`;
  }
  return expr;
}

/**
 * 還原舊網銀 HTML 留下的跳脫字元（例如 `&amp;`）。只用於舊版交易；
 * App API 的描述已是原文，再還原會把不同名稱變成相同。
 */
function unescapedHtmlSql(expr: string): string {
  // `&amp;` 最後還原，避免 `&amp;lt;` 被還原兩次。
  for (const [entity, char] of [
    ["&lt;", "<"],
    ["&gt;", ">"],
    ["&amp;", "&"],
  ]) {
    expr = `replace(${expr}, '${entity}', '${char}')`;
  }
  return expr;
}

/**
 * 舊版交易（網銀 v2 銀行列號、或未帶生命週期段的早期 v3）與新版 v3
 * （unbilled／bill:<期別> 段）序號不相容，同一筆消費會共存重複計入。
 * 合併必須同時滿足，避免把同日同額的另一筆消費誤刪：
 * - 同生命週期狀態：舊已出帳不合併進仍在未出帳清單的新交易，反之亦然；
 *   結帳轉換由 card-unbilled-write 的 mergeAcrossIds 處理，不在此跨狀態配對。
 * - 本次同步確實取得對應清單：新已出帳的期別須在本次取得的帳單內，
 *   新未出帳須在未出帳清單確認完整時；帳單查詢失敗回空清單時不合併。
 * - 卡號末四碼可確認且相同、消費日、入帳日、簽名金額、幣別相同，
 *   描述正規化（連續空白含全形縮一格，舊版另還原 HTML 跳脫字元）後相同。
 * - 群組兩側筆數完全相等才配對；筆數不等整組保留。配對依序號數值
 *   排序（同群組 ID 前綴相同，先比長度再比字串即數值序，列號 2 在
 *   10 之前），對齊銀行清單順序與新版出現序號。
 * - 群組內沒有兩側都已連結發票的配對：每筆交易只能連結一張，合併會
 *   清掉其中一個連結。整組保留，待使用者解除其一後再合併；只合併其餘
 *   配對會使兩側筆數不等，之後無法收斂。
 * 分類、偏好與關聯由 mergeTransactionStatements 移至保留的新版交易。
 */
function hncbLegacyTransactionMergesCte(
  context: HncbLegacyMergeContext,
): string {
  const periods = [
    ...new Set(
      (context.fetchedBillPeriods ?? []).filter((period) =>
        /^\d{4}-\d{2}$/.test(period),
      ),
    ),
  ];
  const billedEligible =
    periods.length > 0
      ? `substr(t.source_id, instr(t.source_id, ':bill:') + 6, 7) IN (${periods
          .map((period) => `'${period}'`)
          .join(", ")})`
      : "0";
  const unbilledEligible = context.unbilledComplete ? "1" : "0";
  const stateSql = `CASE
      WHEN t.status = 'pending' THEN 'unbilled'
      WHEN json_valid(COALESCE(t.raw_payload, '{}'))
        AND json_extract(t.raw_payload, '$.unbilled') = 1 THEN 'unbilled'
      ELSE 'billed'
    END`;
  // 新版狀態以 ID 生命週期段為準；舊版無此段，依 status／raw.unbilled。
  const currentStateSql = `CASE
      WHEN t.source_id LIKE '%:unbilled:%' THEN 'unbilled'
      ELSE 'billed'
    END`;
  const fields = (state: string, description: string) => `
    t.id,
    t.source_id,
    t.card_last4 AS card_key,
    substr(t.authorized_at, 1, 10) AS day_key,
    t.amount,
    t.currency,
    ${description} AS desc_key,
    ${state} AS state_key,
    COALESCE(
      t.posted_date,
      CASE WHEN ${state} = 'billed'
        THEN substr(t.authorized_at, 1, 10) ELSE '' END
    ) AS posted_key`;
  const description = normalizedDescriptionSql("t.description");
  const linked = (id: string) => `EXISTS (
        SELECT 1 FROM invoice_transaction_preferences
        WHERE transaction_id = ${id} AND decision = 'linked'
      )`;
  const partition = `PARTITION BY card_key, day_key, amount, currency,
        desc_key, state_key, posted_key`;
  return `WITH legacy_raw AS (
  SELECT ${fields(stateSql, unescapedHtmlSql(description))}
  FROM bank_transactions t
  WHERE t.connector_id = 'hncb'
    AND t.card_last4 GLOB '[0-9][0-9][0-9][0-9]'
    AND (
      t.source_id LIKE 'hncb:card:tx:v2:%'
      OR (
        t.source_id LIKE 'hncb:card:tx:v3:%'
        AND t.source_id NOT LIKE '%:unbilled:%'
        AND t.source_id NOT LIKE '%:bill:%'
      )
    )
),
legacy AS (
  SELECT *,
    ROW_NUMBER() OVER (${partition} ORDER BY length(source_id), source_id) AS rn,
    COUNT(*) OVER (${partition}) AS cnt
  FROM legacy_raw
),
current_raw AS (
  SELECT ${fields(currentStateSql, description)},
    CASE
      WHEN ${currentStateSql} = 'unbilled' THEN ${unbilledEligible}
      ELSE ${billedEligible}
    END AS eligible
  FROM bank_transactions t
  WHERE t.connector_id = 'hncb'
    AND t.card_last4 GLOB '[0-9][0-9][0-9][0-9]'
    AND t.source_id LIKE 'hncb:card:tx:v3:%'
    AND (
      t.source_id LIKE '%:unbilled:%'
      OR t.source_id LIKE '%:bill:%'
    )
),
current_tx AS (
  SELECT *,
    ROW_NUMBER() OVER (${partition} ORDER BY length(source_id), source_id) AS rn,
    COUNT(*) OVER (${partition}) AS cnt
  FROM current_raw
),
pairs AS (
  SELECT l.id AS old_id, c.id AS new_id,
    MAX(${linked("l.id")} AND ${linked("c.id")}) OVER (
      PARTITION BY l.card_key, l.day_key, l.amount, l.currency,
        l.desc_key, l.state_key, l.posted_key
    ) AS has_invoice_conflict
  FROM legacy l
  JOIN current_tx c
    ON c.card_key = l.card_key
    AND c.day_key = l.day_key
    AND c.amount = l.amount
    AND c.currency = l.currency
    AND c.desc_key = l.desc_key
    AND c.state_key = l.state_key
    AND c.posted_key = l.posted_key
    AND c.rn = l.rn
    AND c.cnt = l.cnt
    AND c.eligible = 1
),
merges AS (
  SELECT old_id, new_id FROM pairs WHERE has_invoice_conflict = 0
)`;
}

/**
 * 冪等收斂任何殘留的華南實體卡帳戶（credit:hncb:<last4>）至共用主帳戶。
 * 舊版以主要卡末四碼建帳戶（credit:hncb:<last4>），主要卡改變就多一個帳戶；
 * 收斂至歸戶帳戶 credit:hncb:main，避免資產頁重複計算負債。
 */
export function reconcileHncbCreditAccountStatements(
  db: D1Database,
  legacyMergeContext: HncbLegacyMergeContext = {},
) {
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
    ...mergeTransactionStatements(
      hncbLegacyTransactionMergesCte(legacyMergeContext),
    ),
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
