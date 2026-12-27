import type { SyncWriteRecord } from "../../features/sync/persistence";
import { mergeLegacyTransactionStatements } from "../../features/sync/transaction-merge";
import { FIRSTBANK_CREDIT_ACCOUNT_ID } from "./protocol";

const SHARED_ACCOUNT_ID = `firstbank:${FIRSTBANK_CREDIT_ACCOUNT_ID}`;
const CARD_TRANSACTION_PREFIX = "firstbank:card:tx:";
const PAYMENT_PREFIX = "firstbank:card:payment:";
/** 前綴後為 16 碼雜湊，其後是同日同額繳款的序號（第一筆沒有序號）。 */
const PAYMENT_OCCURRENCE_START = PAYMENT_PREFIX.length + 16;

const LEGACY_ACCOUNTS = `SELECT id FROM bank_accounts
  WHERE connector_id = 'firstbank' AND account_type = 'credit'
    AND id <> '${SHARED_ACCOUNT_ID}'`;
const CREDIT_ACCOUNTS = `SELECT id FROM bank_accounts
  WHERE connector_id = 'firstbank' AND account_type = 'credit'`;

/** 未出帳與帳單明細銜接用的卡號末四碼。 */
export function firstbankCardId(row: {
  source_id: string;
  raw_payload: string;
}): string | undefined {
  if (!row.source_id.startsWith(CARD_TRANSACTION_PREFIX)) return undefined;
  try {
    const raw = JSON.parse(row.raw_payload) as { cardLast4?: unknown } | null;
    return typeof raw?.cardLast4 === "string" ? raw.cardLast4 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 將舊版依卡號末四碼拆分的信用卡帳戶併入共用帳戶。
 *
 * 舊版在沒有消費、讀不到卡號時會另建帳戶，之後不再更新的餘額會重複計入負債。
 * 交易保留原 id，使用者的分類、備註、發票與定期支出關聯一併保留。
 */
export async function consolidateFirstbankCreditAccounts(
  db: D1Database,
  now: string,
) {
  const legacyIds = (
    await db.prepare(LEGACY_ACCOUNTS).all<{ id: string }>()
  ).results.map((row) => row.id);
  if (legacyIds.length === 0) return;

  // 同一次同步寫入的同期帳單分屬不同卡片，金額須合計；較早寫入的是同一張帳單
  // 換了識別前的副本，只用來補缺少的欄位。
  const copies = `WITH copies AS MATERIALIZED (
      SELECT billing_period, currency, updated_at, MIN(id) AS id, COUNT(*) AS cards,
        CASE WHEN COUNT(statement_amount) = COUNT(*) THEN SUM(statement_amount) END AS statement_amount,
        CASE WHEN COUNT(minimum_payment) = COUNT(*) THEN SUM(minimum_payment) END AS minimum_payment,
        SUM(paid_amount) AS paid_amount,
        CASE WHEN MIN(is_paid) = 0 THEN 0
          WHEN COUNT(is_paid) = COUNT(*) THEN 1 END AS is_paid,
        MAX(payment_due_date) AS payment_due_date,
        MAX(statement_closing_date) AS statement_closing_date
      FROM credit_card_bills WHERE account_id IN (${CREDIT_ACCOUNTS})
      GROUP BY billing_period, currency, updated_at
    ), ranked AS MATERIALIZED (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY billing_period ORDER BY updated_at DESC, id) AS position
      FROM copies
    )`;
  const olderCopy = `FROM ranked older
    WHERE older.billing_period = kept.billing_period
      AND older.currency = kept.currency`;
  const billColumns = [
    "statement_amount",
    "minimum_payment",
    "paid_amount",
    "payment_due_date",
    "statement_closing_date",
  ];

  await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO bank_accounts (
        id, connector_id, source_id, institution_name, account_name,
        account_type, currency, credit_limit, raw_payload, created_at, updated_at
      )
      SELECT '${SHARED_ACCOUNT_ID}', 'firstbank', '${FIRSTBANK_CREDIT_ACCOUNT_ID}',
        institution_name, '第一銀行信用卡', 'credit', currency, credit_limit,
        '{}', created_at, updated_at
      FROM bank_accounts WHERE id IN (${LEGACY_ACCOUNTS})
      ORDER BY updated_at DESC, id LIMIT 1`,
    ),
    // 繳款與回饋不屬於特定卡片，只替消費補上末四碼。
    db.prepare(
      `UPDATE bank_transactions
      SET card_last4 = (SELECT substr(source_id, -4) FROM bank_accounts
        WHERE id = bank_transactions.account_id)
      WHERE account_id IN (${LEGACY_ACCOUNTS})
        AND source_id LIKE '${CARD_TRANSACTION_PREFIX}%'
        AND amount < 0 AND card_last4 IS NULL`,
    ),
    // 同一筆繳款曾以有卡號與沒有卡號兩種識別各存一份。
    ...mergeLegacyTransactionStatements(
      db,
      `SELECT old.id AS old_id, target.id AS new_id
      FROM bank_transactions old
      JOIN bank_transactions target
        ON target.account_id IN (${LEGACY_ACCOUNTS})
       AND (target.source_id = old.source_id OR (
         target.source_id LIKE '${PAYMENT_PREFIX}%'
         AND old.source_id LIKE '${PAYMENT_PREFIX}%'
         AND substr(target.source_id, ${PAYMENT_OCCURRENCE_START + 1})
           = substr(old.source_id, ${PAYMENT_OCCURRENCE_START + 1})
         AND target.posted_date = old.posted_date
         AND target.amount = old.amount
         AND target.currency = old.currency
         AND target.description IS old.description))
      WHERE old.account_id = '${SHARED_ACCOUNT_ID}'`,
    ),
    db.prepare(
      `UPDATE bank_transactions SET account_id = '${SHARED_ACCOUNT_ID}'
      WHERE account_id IN (${LEGACY_ACCOUNTS})
        AND NOT EXISTS (SELECT 1 FROM bank_transactions current
          WHERE current.account_id = '${SHARED_ACCOUNT_ID}'
            AND current.source_id = bank_transactions.source_id)`,
    ),
    db.prepare(
      `${copies}, merged AS MATERIALIZED (
        SELECT kept.id, ${billColumns
          .map(
            (column) => `(SELECT older.${column} ${olderCopy}
              AND older.${column} IS NOT NULL
              ORDER BY older.position LIMIT 1) AS ${column}`,
          )
          .join(", ")},
          (SELECT MAX(older.is_paid) ${olderCopy}
            AND (older.position = kept.position
              OR older.statement_amount IS NULL
              OR kept.statement_amount IS NULL
              OR older.statement_amount = kept.statement_amount)) AS is_paid
        FROM ranked kept WHERE kept.position = 1
          AND (kept.cards > 1 OR EXISTS (SELECT 1 ${olderCopy}
            AND older.position > 1))
      )
      UPDATE credit_card_bills SET ${[...billColumns, "is_paid"]
        .map((column) => `${column} = merged.${column}`)
        .join(", ")}
      FROM merged WHERE credit_card_bills.id = merged.id`,
    ),
    db.prepare(
      `${copies}
      DELETE FROM credit_card_bills
      WHERE account_id IN (${CREDIT_ACCOUNTS})
        AND id NOT IN (SELECT id FROM ranked WHERE position = 1)`,
    ),
    db.prepare(
      `UPDATE credit_card_bills SET account_id = '${SHARED_ACCOUNT_ID}'
      WHERE account_id IN (${LEGACY_ACCOUNTS})`,
    ),
    // 共用帳戶只取最新一筆餘額；搬移前先換算成各卡當時的合計，即使後續寫入
    // 失敗，負債仍是完整金額。同一時間的無卡號餘額不含在內，由合計取代。
    db.prepare(
      `DELETE FROM bank_balance_snapshots
      WHERE account_id = '${SHARED_ACCOUNT_ID}'
        AND as_of_at IN (SELECT as_of_at FROM bank_balance_snapshots
          WHERE account_id IN (${LEGACY_ACCOUNTS}))`,
    ),
    ...(legacyIds.length > 1
      ? [
          db.prepare(
            `WITH totals AS MATERIALIZED (
              SELECT snapshot.id, SUM(latest.balance) AS balance,
                SUM(latest.statement_balance) AS statement_balance
              FROM bank_balance_snapshots snapshot
              JOIN bank_accounts card ON card.id IN (${LEGACY_ACCOUNTS})
              JOIN bank_balance_snapshots latest ON latest.id = (
                SELECT id FROM bank_balance_snapshots
                WHERE account_id = card.id AND as_of_at <= snapshot.as_of_at
                ORDER BY as_of_at DESC, updated_at DESC LIMIT 1)
              WHERE snapshot.account_id IN (${LEGACY_ACCOUNTS})
              GROUP BY snapshot.id
            )
            UPDATE bank_balance_snapshots
            SET balance = totals.balance,
              statement_balance = totals.statement_balance,
              no_payment_needed = totals.balance >= 0
            FROM totals WHERE bank_balance_snapshots.id = totals.id`,
          ),
        ]
      : []),
    db.prepare(
      `UPDATE OR REPLACE bank_balance_snapshots
      SET account_id = '${SHARED_ACCOUNT_ID}'
      WHERE account_id IN (${LEGACY_ACCOUNTS})`,
    ),
    db.prepare(
      `INSERT OR IGNORE INTO bank_account_payment_accounts
        (account_id, payment_account_id, created_at, updated_at)
      SELECT '${SHARED_ACCOUNT_ID}', payment_account_id, created_at, updated_at
      FROM bank_account_payment_accounts
      WHERE account_id IN (${LEGACY_ACCOUNTS})
      ORDER BY updated_at DESC, account_id LIMIT 1`,
    ),
    db.prepare(
      `DELETE FROM bank_account_payment_accounts
      WHERE account_id IN (${LEGACY_ACCOUNTS})`,
    ),
    // 這兩張表的外鍵在刪除帳戶時會清空或連帶刪除使用者設定，須先移轉。
    ...["manual_recurring_expenses", "recurring_expense_preferences"].map(
      (table) =>
        db.prepare(
          `UPDATE ${table} SET account_id = '${SHARED_ACCOUNT_ID}'
          WHERE account_id IN (${LEGACY_ACCOUNTS})`,
        ),
    ),
    // 刪除帳戶的 trigger 會移除快照中的項目，之後重新辨識就找不到原本的設定鍵。
    // 只換帳戶參照，保留 key；更換 token 讓進行中的分析不會寫回舊帳戶。
    ...legacyIds.map((id) => {
      const reference = `"accountId":${JSON.stringify(id)}`;
      return db
        .prepare(
          `UPDATE recurring_expense_snapshot
          SET token = lower(hex(randomblob(16))), items = replace(items, ?1, ?2)
          WHERE instr(items, ?1) > 0`,
        )
        .bind(reference, `"accountId":${JSON.stringify(SHARED_ACCOUNT_ID)}`);
    }),
    // 使用者設定互相衝突而無法合併的交易留在原帳戶；帳戶停用，不再計入負債。
    db
      .prepare(
        `UPDATE bank_accounts SET inactive_at = COALESCE(inactive_at, ?)
        WHERE id IN (${LEGACY_ACCOUNTS})
          AND EXISTS (SELECT 1 FROM bank_transactions
            WHERE account_id = bank_accounts.id)`,
      )
      .bind(now),
    db.prepare(
      `DELETE FROM bank_accounts
      WHERE id IN (${LEGACY_ACCOUNTS})
        AND NOT EXISTS (SELECT 1 FROM bank_transactions
          WHERE account_id = bank_accounts.id)`,
    ),
  ]);
}

type StoredCardTransaction = {
  id: string;
  source_id: string;
  posted_date: string | null;
  amount: number;
  currency: string;
  description: string | null;
};

function paymentKey(row: StoredCardTransaction) {
  return JSON.stringify([
    row.posted_date,
    row.amount,
    row.currency,
    row.description,
    row.source_id.slice(PAYMENT_OCCURRENCE_START),
  ]);
}

/**
 * 併入共用帳戶的交易保留原 id，舊繳款的識別雜湊也可能含卡號；重新同步時
 * 對齊既有列，避免重複新增，並讓未出帳銜接比對到同一筆。
 */
export async function alignStoredFirstbankCardTransactionIds(
  db: D1Database,
  records: SyncWriteRecord[],
): Promise<SyncWriteRecord[]> {
  const stored = (
    await db
      .prepare(
        `SELECT id, source_id, posted_date, amount, currency, description
        FROM bank_transactions WHERE account_id = ?`,
      )
      .bind(SHARED_ACCOUNT_ID)
      .all<StoredCardTransaction>()
  ).results;
  const bySourceId = new Map(stored.map((row) => [row.source_id, row]));
  const incoming = records
    .filter(
      (record) =>
        record.entityType === "bank_transaction" &&
        record.payload.account_id === SHARED_ACCOUNT_ID,
    )
    .map((record) => record.payload as StoredCardTransaction);
  const incomingSourceIds = new Set(incoming.map((row) => row.source_id));
  // 識別完全相同的先配對；其餘繳款只在兩側都唯一時才視為同一筆，
  // 避免不同卡片的同日同額繳款共用既有列而漏存。
  const storedPayments = uniquePayments(
    stored.filter((row) => !incomingSourceIds.has(row.source_id)),
  );
  const incomingPayments = uniquePayments(
    incoming.filter((row) => !bySourceId.has(row.source_id)),
  );
  return records.map((record) => {
    if (
      record.entityType !== "bank_transaction" ||
      record.payload.account_id !== SHARED_ACCOUNT_ID
    )
      return record;
    const row = record.payload as StoredCardTransaction;
    const key = paymentKey(row);
    const existing =
      bySourceId.get(row.source_id) ??
      (incomingPayments.get(key)?.source_id === row.source_id
        ? storedPayments.get(key)
        : undefined);
    if (!existing) return record;
    return {
      ...record,
      recordKey: existing.id,
      payload: {
        ...record.payload,
        id: existing.id,
        source_id: existing.source_id,
      },
    };
  });
}

/** 同日、同額、同摘要且同序號的繳款只有一筆時才保留。 */
function uniquePayments(rows: StoredCardTransaction[]) {
  const unique = new Map<string, StoredCardTransaction | undefined>();
  for (const row of rows) {
    if (!row.source_id.startsWith(PAYMENT_PREFIX)) continue;
    const key = paymentKey(row);
    unique.set(key, unique.has(key) ? undefined : row);
  }
  return unique;
}
