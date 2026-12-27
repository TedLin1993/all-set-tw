import {
  AUTO_INVOICE_MATCH_MAX_EARLY_DAYS,
  type CashFlowInclusion,
} from "@taiwan-fin-hub/shared";
import {
  bankTransactionDay,
  visibleBankTransactionFilter,
} from "../bank/repository";
import { createDrizzle, isNotSupersededInvestmentTransaction } from "../../db";
import { and, sql, type SQL } from "drizzle-orm";

export const DAY_BATCH_SIZE = 32;

export interface ActivitySearchInput {
  q: string;
  recurringOnly?: "1";
  minAmount?: number;
  maxAmount?: number;
  cashFlowInclusion?: CashFlowInclusion;
  from?: string;
  to?: string;
  source?: "all" | "bank" | "card" | "invoice" | "manual";
  flow?: "all" | "income" | "expense";
  category?: string;
  /** 依顯示的分類名稱篩選；MCP 使用，AI 助理看到的是名稱而非分類 ID。 */
  categoryLabel?: string;
}

/** Read bounded candidate days; full same-day context preserves invoice matching. */
export async function findActivitySearchDays(
  db: D1Database,
  input: ActivitySearchInput,
  matchingAccountIds: string[] = [],
  beforeDay?: string,
  inclusive = false,
) {
  const q = input.q.toLowerCase();
  // 純金額搜尋先縮小台幣候選日期。搭配關鍵字時可能命中發票，但要比對配對後的刷卡實付。
  const amountOnly = !q && (input.minAmount != null || input.maxAmount != null);
  const amountRange = (amount: SQL) =>
    and(
      input.minAmount != null
        ? sql`abs(${amount}) >= ${input.minAmount}`
        : undefined,
      input.maxAmount != null
        ? sql`abs(${amount}) <= ${input.maxAmount}`
        : undefined,
    );
  const dayFilter = and(
    sql`day != ''`,
    input.from ? sql`day >= ${input.from}` : undefined,
    input.to ? sql`day <= ${input.to}` : undefined,
    beforeDay
      ? inclusive
        ? sql`day <= ${beforeDay}`
        : sql`day < ${beforeDay}`
      : undefined,
  );
  // 空白搜尋只需要扣款日，避免為最近支出掃描所有發票與證券日期。
  if (input.recurringOnly && !q) {
    const days = await createDrizzle(db).all<{ day: string }>(sql`
      SELECT DISTINCT ${bankTransactionDay} AS day
      FROM bank_transactions txn JOIN bank_accounts account ON account.id = txn.account_id
      WHERE ${dayFilter} AND ${visibleBankTransactionFilter}
        AND txn.amount < 0 AND txn.transfer_peer_id IS NULL
        ${amountOnly ? sql`AND (txn.currency <> 'TWD' OR (${amountRange(sql`txn.amount`)}))` : sql.empty()}
      ORDER BY day DESC LIMIT ${DAY_BATCH_SIZE + 1}`);
    return days.map((row) => row.day);
  }
  const matchingIds = JSON.stringify(matchingAccountIds);

  // 先依交易日索引取最新的一批相異日期，多取一天判斷是否還有下一批。
  // 更早的銀行日期不可能進入合併後的前幾天。跨日配對仍以交易日篩選。
  const rows = await createDrizzle(db).all<{ day: string }>(sql`
    WITH matching_invoices AS (
      SELECT id, amount, invoice_date FROM invoices
      WHERE ${amountOnly ? sql`${amountRange(sql`amount`)} AND` : sql.empty()} (instr(lower(COALESCE(seller_name, '') || ' ' || COALESCE(invoice_number, '') || ' 電子發票'), ${q}) > 0
        OR id IN (SELECT invoice_id FROM invoice_line_items WHERE ${q} <> '' AND instr(lower(description), ${q}) > 0))
    ), bank_days AS (
      SELECT DISTINCT CASE WHEN length(txn.authorized_at) > 10
        THEN COALESCE(date(txn.authorized_at, '+8 hours'), substr(txn.authorized_at, 1, 10))
        ELSE substr(COALESCE(txn.authorized_at, txn.posted_date), 1, 10) END AS day
      FROM bank_transactions txn
      JOIN bank_accounts account ON account.id = txn.account_id
      LEFT JOIN bank_transaction_preferences preference ON preference.transaction_id = txn.id
      WHERE ${dayFilter}
        ${amountOnly ? sql`AND (txn.currency <> 'TWD' OR (${amountRange(sql`txn.amount`)}))` : sql.empty()}
        AND account.canonical_account_id IS NULL AND (txn.status <> 'pending' OR txn.matched_transaction_id IS NULL) AND (
        EXISTS (SELECT 1 FROM classification_categories WHERE instr(lower(label), ${q}) > 0)
        OR instr(lower(COALESCE(txn.description, '') || ' ' || COALESCE(txn.counterparty, '') || ' ' ||
          COALESCE(account.institution_name, '') || ' ' || COALESCE(account.account_name, '') || ' ' ||
          COALESCE(account.account_last4, '') || ' ' || COALESCE(preference.note, '') || ' 銀行 信用卡'), ${q}) > 0
        OR account.id IN (SELECT value FROM json_each(${matchingIds}))
      )
      ORDER BY day DESC LIMIT ${DAY_BATCH_SIZE + 1}
    ), candidates AS (
      SELECT day FROM bank_days
      UNION ALL
      SELECT CASE WHEN length(invoice_date) > 10
        THEN COALESCE(date(invoice_date, '+8 hours'), substr(invoice_date, 1, 10))
        ELSE invoice_date END AS day
      FROM matching_invoices
      UNION ALL
      -- 跨日手動配對的活動在交易日期，命中發票時一併回傳該交易日期。
      SELECT CASE WHEN length(txn.authorized_at) > 10
        THEN COALESCE(date(txn.authorized_at, '+8 hours'), substr(txn.authorized_at, 1, 10))
        ELSE substr(COALESCE(txn.authorized_at, txn.posted_date), 1, 10) END AS day
      FROM matching_invoices
      JOIN invoice_transaction_preferences link
        ON link.invoice_id = matching_invoices.id AND link.decision = 'linked'
      JOIN bank_transactions txn ON txn.id = link.transaction_id
      ${
        // 自動跨日配對也呈現在刷卡日期；多出的日期若沒有配對，不會產生結果。空白關鍵字時 bank_days 已涵蓋。
        q
          ? sql`UNION ALL
      SELECT ${bankTransactionDay} AS day
      FROM matching_invoices
      JOIN bank_transactions txn
        ON ${bankTransactionDay} >= date(matching_invoices.invoice_date, '+8 hours', ${`-${AUTO_INVOICE_MATCH_MAX_EARLY_DAYS} days`})
        AND ${bankTransactionDay} < date(matching_invoices.invoice_date, '+8 hours')
      JOIN bank_accounts account ON account.id = txn.account_id
      WHERE account.account_type = 'credit' AND txn.currency = 'TWD'
        AND txn.amount = -matching_invoices.amount`
          : sql.empty()
      }
      UNION ALL
      SELECT substr(effective_date, 1, 10) AS day FROM investment_transactions
      WHERE instr(lower(COALESCE(name, '') || ' ' || COALESCE(symbol, '') || ' ' ||
        COALESCE(transaction_name, '') || ' ' || COALESCE(transaction_code, '') || ' 投資'), ${q}) > 0
        AND ${isNotSupersededInvestmentTransaction()}
    )
    SELECT DISTINCT day FROM candidates
    WHERE ${dayFilter}
    ORDER BY day DESC LIMIT ${DAY_BATCH_SIZE + 1}
  `);
  return rows.map((row) => row.day);
}
