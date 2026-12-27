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
  const legacy = await db.prepare(`${LEGACY_ACCOUNTS} LIMIT 1`).first();
  if (!legacy) return;

  // 同期帳單保留最近更新的一列，缺少的欄位由另一列補上。
  const billOrder = `ORDER BY other.updated_at DESC, other.id`;
  const samePeriodBills = `FROM credit_card_bills other
    WHERE other.account_id IN (${CREDIT_ACCOUNTS})
      AND other.billing_period = credit_card_bills.billing_period`;
  const billFields = [
    "statement_amount",
    "minimum_payment",
    "paid_amount",
    "payment_due_date",
    "statement_closing_date",
  ].map(
    (column) => `${column} = COALESCE(${column}, (
      SELECT other.${column} ${samePeriodBills}
        AND other.${column} IS NOT NULL ${billOrder} LIMIT 1))`,
  );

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
      `UPDATE credit_card_bills SET ${billFields.join(", ")},
        is_paid = (SELECT MAX(other.is_paid) ${samePeriodBills})
      WHERE account_id IN (${CREDIT_ACCOUNTS})
        AND (SELECT COUNT(*) ${samePeriodBills}) > 1`,
    ),
    db.prepare(
      `DELETE FROM credit_card_bills
      WHERE account_id IN (${CREDIT_ACCOUNTS})
        AND id <> (SELECT other.id ${samePeriodBills} ${billOrder} LIMIT 1)`,
    ),
    db.prepare(
      `UPDATE credit_card_bills SET account_id = '${SHARED_ACCOUNT_ID}'
      WHERE account_id IN (${LEGACY_ACCOUNTS})`,
    ),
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
  const byPayment = new Map(
    stored
      .filter((row) => row.source_id.startsWith(PAYMENT_PREFIX))
      .map((row) => [paymentKey(row), row]),
  );
  return records.map((record) => {
    if (
      record.entityType !== "bank_transaction" ||
      record.payload.account_id !== SHARED_ACCOUNT_ID
    )
      return record;
    const row = record.payload as StoredCardTransaction;
    const existing =
      bySourceId.get(row.source_id) ??
      (row.source_id.startsWith(PAYMENT_PREFIX)
        ? byPayment.get(paymentKey(row))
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
