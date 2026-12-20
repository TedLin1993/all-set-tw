import { mergeLegacyTransactionStatements } from "../../features/sync/transaction-merge";

const MAX_BIND_PARAMETERS = 90;

/**
 * Restore the source-of-truth unpaid state for explicitly identified current
 * Cathay statements. Shared persistence intentionally keeps an existing paid
 * value sticky, so this repair must run after promotion and remain narrowly
 * scoped to the current sync result.
 */
export function reconcileCathayUnpaidCurrentBillStatements(
  db: D1Database,
  billIds: string[],
): D1PreparedStatement[] {
  if (billIds.length === 0) return [];

  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < billIds.length; offset += MAX_BIND_PARAMETERS) {
    const ids = billIds.slice(offset, offset + MAX_BIND_PARAMETERS);
    const placeholders = ids.map(() => "?").join(", ");
    statements.push(
      db
        .prepare(
          `UPDATE credit_card_bills
           SET is_paid = 0
           WHERE connector_id = 'cathaybk'
             AND is_paid = 1
             AND id IN (${placeholders})`,
        )
        .bind(...ids),
    );
  }
  return statements;
}

/** 本次同步未再回報的國泰貸款帳戶標記為停用（例如已清償），保留歷史資料。 */
export function deactivateMissingCathayLoanAccountsStatement(
  db: D1Database,
  activeSourceIds: readonly string[],
  now: string,
) {
  return db
    .prepare(
      `UPDATE bank_accounts
       SET inactive_at = ?, updated_at = ?
       WHERE connector_id = 'cathaybk'
         AND account_type = 'loan'
         AND source_id LIKE 'loan:cathaybk:%'
         AND inactive_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM json_each(?) active
           WHERE active.value = bank_accounts.source_id
         )`,
    )
    .bind(now, now, JSON.stringify(activeSourceIds));
}

export async function reconcileCathayDepositTransactionStatements(
  db: D1Database,
  incomingSourceIds: string[],
) {
  // 直接比對完整 source_id，保留日期、帳戶、金額及同筆序號。只展開仍有補位的舊列。
  const legacy = `WITH RECURSIVE collapsed(id, normalized) AS (
    SELECT id, source_id FROM bank_transactions
    WHERE connector_id = 'cathaybk' AND source_id LIKE '____-__-__%:bank:cathaybk:%'
      AND instr(source_id, '  ') > 0
    UNION ALL
    SELECT id, replace(normalized, '  ', ' ') FROM collapsed
    WHERE instr(normalized, '  ') > 0
  ), legacy AS (
    SELECT t.id, t.account_id, t.currency, t.posted_date, t.amount, t.authorized_at, t.created_at, c.normalized FROM collapsed c JOIN bank_transactions t ON t.id = c.id
    WHERE instr(c.normalized, '  ') = 0
  )`;
  // 寫入前只檢查是否有可能重疊的識別碼，避免一般同步反覆執行移轉 SQL。
  const candidate = await db
    .prepare(
      `${legacy}
    SELECT 1 FROM legacy a
    LEFT JOIN bank_transactions b ON b.connector_id = 'cathaybk'
      AND b.account_id = a.account_id AND b.source_id = a.normalized
    GROUP BY a.account_id, a.normalized
    HAVING count(*) > 1 OR count(b.id) > 0 OR a.normalized IN (SELECT value FROM json_each(?))
    LIMIT 1`,
    )
    .bind(JSON.stringify(incomingSourceIds))
    .first();
  if (!candidate) return [];

  const match = `b.account_id = a.account_id AND b.currency = a.currency
    AND b.posted_date = a.posted_date AND b.amount = a.amount
    AND b.authorized_at IS a.authorized_at`;

  return [
    // 回溯期外也可能留有長短兩版。只合併不同批次建立、交易時間明確的舊列。
    ...mergeLegacyTransactionStatements(
      db,
      `${legacy}
      SELECT a.id AS old_id, b.id AS new_id FROM legacy a
      JOIN legacy b ON ${match} AND b.normalized = a.normalized
      WHERE length(a.authorized_at) > 10 AND b.created_at < a.created_at`,
    ),
    // 回溯期內的新列已在同一批次寫入，將舊列的設定與引用移至穩定 ID。
    ...mergeLegacyTransactionStatements(
      db,
      `${legacy}
      SELECT a.id AS old_id, b.id AS new_id FROM legacy a
      JOIN bank_transactions b ON ${match} AND b.connector_id = 'cathaybk'
        AND b.source_id = a.normalized
      WHERE b.created_at <> a.created_at`,
    ),
  ];
}
