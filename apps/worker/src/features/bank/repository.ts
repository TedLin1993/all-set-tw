import type { BankResult, DayRange } from "./result-repository";
import {
  createDrizzle,
  bankAccountPaymentAccounts,
  bankAccounts,
  bankBalanceSnapshots,
  bankTransactionPreferences,
  bankTransactions,
  creditCardBills,
} from "../../db";
import { and, asc, desc, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BankAccountTransactionsUnavailableReason } from "@taiwan-fin-hub/shared";
import type { TransactionPageCursor } from "../investments/repository";
import type { MonthDateRange } from "../../platform/month-range";

const txn = alias(bankTransactions, "txn");
const account = alias(bankAccounts, "account");
const preference = alias(bankTransactionPreferences, "preference");
const balance = alias(bankBalanceSnapshots, "balance");
const bill = alias(creditCardBills, "b");
const billAccount = alias(bankAccounts, "a");
const paymentOverride = alias(bankAccountPaymentAccounts, "payment_override");

// Must match idx_bank_transactions_transaction_day so range scans stay indexed.
export const bankTransactionDaySql = `CASE WHEN length(txn.authorized_at) > 10
  THEN COALESCE(date(txn.authorized_at, '+8 hours'), substr(txn.authorized_at, 1, 10))
  ELSE substr(COALESCE(txn.authorized_at, txn.posted_date), 1, 10) END`;

export const bankTransactionDay = sql.raw(bankTransactionDaySql);

/** 接在 `json_each(DayRange[]) r` 之後，逐一以交易日索引讀取各日期範圍。 */
export const bankTransactionsInRangesSql = `CROSS JOIN bank_transactions txn
  ON (${bankTransactionDaySql}) >= r.value->>'from' AND (${bankTransactionDaySql}) <= r.value->>'to'`;

export const visibleBankTransactionFilter = and(
  isNull(account.canonicalAccountId),
  sql`(${txn.status} <> 'pending' OR ${txn.matchedTransactionId} IS NULL)`,
);

// Drizzle 逐列轉換 sql`.as()` 的成本高於直接引用欄位，而這裡一次會讀數百筆；
// 只有會與另一張表同名的欄位才用別名。
const bankTransactionColumns = {
  id: txn.id,
  connectorId: txn.connectorId,
  accountId: txn.accountId,
  accountSourceId: sql<string>`${account.sourceId}`.as("accountSourceId"),
  accountName: account.accountName,
  cardLast4: txn.cardLast4,
  cardName: txn.cardName,
  institutionName: account.institutionName,
  accountType: account.accountType,
  bankCode: account.bankCode,
  accountLast4: account.accountLast4,
  sourceId: txn.sourceId,
  transferPeerId: txn.transferPeerId,
  postedDate: txn.postedDate,
  authorizedAt: txn.authorizedAt,
  amount: txn.amount,
  currency: txn.currency,
  description: txn.description,
  counterparty: txn.counterparty,
  status: sql<"pending" | "posted">`${txn.status}`,
  effectiveDate: sql<string>`${txn.effectiveDate}`,
  updatedAt: txn.updatedAt,
  calculationPreference: preference.excludedFromCalculation,
  note: preference.note,
};

const creditCardBillColumns = {
  id: bill.id,
  connectorId: bill.connectorId,
  accountId: bill.accountId,
  accountSourceId: sql<string>`${billAccount.sourceId}`.as("accountSourceId"),
  sourceId: bill.sourceId,
  billingPeriod: bill.billingPeriod,
  statementAmount: bill.statementAmount,
  minimumPayment: bill.minimumPayment,
  paidAmount: bill.paidAmount,
  isPaid: bill.isPaid,
  paymentDueDate: bill.paymentDueDate,
  statementClosingDate: bill.statementClosingDate,
  currency: bill.currency,
};

export type BankTransactionPageRow = {
  cardLast4?: string | null;
  cardName?: string | null;
  id: string;
  connectorId: string;
  accountId: string;
  accountSourceId: string;
  accountName: string | null;
  institutionName: string | null;
  accountType: string | null;
  bankCode: string | null;
  accountLast4: string | null;
  sourceId: string;
  postedDate: string | null;
  authorizedAt: string | null;
  amount: number;
  currency: string;
  description: string | null;
  counterparty: string | null;
  status: "pending" | "posted";
  effectiveDate: string;
  updatedAt: string;
  calculationPreference: number | null;
  note?: string | null;
  transferPeerId?: string | null;
};

export type CreditCardBillPageCursor = {
  billingPeriod: string;
  accountId: string;
  id: string;
};

// 交易與已發布結果在同一個 SQLite snapshot 讀取，避免混用不同版號。
function bankTransactionQuery(db: D1Database, withResults = false) {
  return createDrizzle(db)
    .select({
      ...bankTransactionColumns,
      storedResult: withResults
        ? sql<string | null>`(
      SELECT json_object('categoryId',r.category_id,'label',c.label,'source',r.classification_source,
        'ruleId',r.classification_rule_id,'classificationExcluded',r.classification_excluded,
        'refund',r.is_refund,'excluded',r.excluded_from_calculation,'stale',r.stale_pending)
      FROM bank_transaction_results r JOIN classification_categories c ON c.id=r.category_id
      WHERE r.transaction_id=txn.id AND (SELECT published=revision FROM bank_result_state WHERE id=1)
    )`
            .mapWith((raw: string): BankResult => {
              const r = JSON.parse(raw);
              return {
                classification: {
                  categoryId: r.categoryId,
                  label: r.label,
                  source: r.source,
                  ...(r.ruleId ? { ruleId: r.ruleId } : {}),
                  ...(r.classificationExcluded != null
                    ? { excludedFromCalculation: !!r.classificationExcluded }
                    : {}),
                  ...(r.refund ? { refund: true } : {}),
                },
                excludedFromCalculation: !!r.excluded,
                ...(r.stale ? { stalePending: true } : {}),
              };
            })
            .as("storedResult")
        : sql<null>`NULL`.as("storedResult"),
    })
    .from(txn)
    .innerJoin(account, eq(account.id, txn.accountId))
    .leftJoin(preference, eq(preference.transactionId, txn.id));
}

export async function listBankAccounts(db: D1Database) {
  return createDrizzle(db)
    .select({
      id: account.id,
      connectorId: account.connectorId,
      sourceId: account.sourceId,
      institutionName: account.institutionName,
      accountName: account.accountName,
      accountType: account.accountType,
      loanCategory: sql<
        "housing" | "personal" | "other" | null
      >`${account.loanCategory}`,
      loanInterestRate: account.loanInterestRate,
      currency: account.currency,
      openedDate: account.openedDate,
      maturityDate: account.maturityDate,
      bankCode: account.bankCode,
      accountLast4: account.accountLast4,
      transactionsUnavailableReason: sql<BankAccountTransactionsUnavailableReason | null>`${account.transactionsUnavailableReason}`,
      balance: balance.balance,
      availableBalance: balance.availableBalance,
      paymentDueDate: balance.paymentDueDate,
      statementClosingDate: balance.statementClosingDate,
      loanPaymentAmount: balance.loanPaymentAmount,
      loanPaymentStatus: sql<
        "scheduled" | "collection_incomplete" | null
      >`${balance.loanPaymentStatus}`,
      loanInstallmentsPaid: balance.loanInstallmentsPaid,
      loanInstallmentsTotal: balance.loanInstallmentsTotal,
      asOfAt: balance.asOfAt,
    })
    .from(account)
    .leftJoin(
      balance,
      eq(
        balance.id,
        sql`(
          SELECT latest.id
          FROM bank_balance_snapshots latest
          WHERE latest.account_id = ${account.id}
          ORDER BY latest.as_of_at DESC, latest.updated_at DESC
          LIMIT 1
        )`,
      ),
    )
    .where(and(isNull(account.canonicalAccountId), isNull(account.inactiveAt)))
    .orderBy(
      asc(account.institutionName),
      asc(account.accountName),
      asc(account.sourceId),
    )
    .all();
}

/** ranges 為 null 時讀取全部可見交易。 */
export async function listVisibleTransactions(
  db: D1Database,
  ranges: DayRange[] | null,
) {
  return bankTransactionQuery(db)
    .where(
      and(
        visibleBankTransactionFilter,
        ranges
          ? sql`${txn.id} IN (SELECT txn.id FROM json_each(${JSON.stringify(ranges)}) r ${sql.raw(bankTransactionsInRangesSql)})`
          : undefined,
      ),
    )
    .orderBy(desc(txn.effectiveDate), desc(txn.updatedAt), desc(txn.id))
    .all();
}

export async function listBankTransactions(
  db: D1Database,
  limit: number,
  cursor?: TransactionPageCursor,
  range?: MonthDateRange,
) {
  return bankTransactionQuery(db, true)
    .where(
      and(
        visibleBankTransactionFilter,
        range
          ? and(
              sql`(${bankTransactionDay}) >= ${range.from}`,
              sql`(${bankTransactionDay}) < ${range.to}`,
            )
          : undefined,
        cursor
          ? sql`(${txn.effectiveDate}, ${txn.updatedAt}, ${txn.id}) < (${cursor.effectiveDate}, ${cursor.updatedAt}, ${cursor.id})`
          : undefined,
      ),
    )
    .orderBy(desc(txn.effectiveDate), desc(txn.updatedAt), desc(txn.id))
    .limit(limit)
    .all();
}

export async function listBankTransactionsInRange(
  db: D1Database,
  range: MonthDateRange,
  days?: string[],
) {
  return bankTransactionQuery(db, true)
    .where(
      and(
        visibleBankTransactionFilter,
        days
          ? sql`(${bankTransactionDay}) IN (SELECT value FROM json_each(${JSON.stringify(days)}))`
          : and(
              sql`(${bankTransactionDay}) >= ${range.from}`,
              sql`(${bankTransactionDay}) < ${range.to}`,
            ),
      ),
    )
    .orderBy(desc(txn.effectiveDate), desc(txn.updatedAt), desc(txn.id))
    .all();
}

export async function listBankTransactionsByIds(db: D1Database, ids: string[]) {
  return bankTransactionQuery(db, true)
    .where(
      and(
        visibleBankTransactionFilter,
        sql`${txn.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
      ),
    )
    .orderBy(desc(txn.effectiveDate), desc(txn.updatedAt), desc(txn.id))
    .all();
}

export async function listBankTransactionsForTransferMatching(
  db: D1Database,
  days: string[],
) {
  const matchDays = [...new Set(days.filter(Boolean))];
  if (matchDays.length === 0) return [];

  return bankTransactionQuery(db)
    .where(
      and(
        visibleBankTransactionFilter,
        eq(txn.status, "posted"),
        ne(txn.amount, 0),
        sql`(${bankTransactionDay}) IN (
          SELECT value FROM json_each(${JSON.stringify(matchDays)})
        )`,
      ),
    )
    .all();
}

/** Card purchases that refunds on the given cards may return. */
export async function listBankTransactionsForRefundMatching(
  db: D1Database,
  accountIds: string[],
  range: { from: string; to: string },
) {
  if (accountIds.length === 0) return [];
  return bankTransactionQuery(db)
    .where(
      and(
        visibleBankTransactionFilter,
        lt(txn.amount, 0),
        sql`${txn.accountId} IN (SELECT value FROM json_each(${JSON.stringify(accountIds)}))`,
        sql`(${bankTransactionDay}) >= ${range.from}`,
        sql`(${bankTransactionDay}) <= ${range.to}`,
      ),
    )
    .all();
}

/** 取得指定帳戶最新一筆已入帳交易的交易日（YYYY-MM-DD），作為即時授權逾期的同步基準。 */
export async function listLatestPostedDaysByAccountIds(
  db: D1Database,
  accountIds: string[],
) {
  const ids = [...new Set(accountIds.filter(Boolean))];
  if (ids.length === 0) return new Map<string, string>();
  const rows = await createDrizzle(db)
    .select({
      accountId: txn.accountId,
      latestDay: sql<string | null>`MAX(${bankTransactionDay})`.as("latestDay"),
    })
    .from(txn)
    .where(
      and(
        eq(txn.status, "posted"),
        sql`${txn.accountId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
      ),
    )
    .groupBy(txn.accountId)
    .all();
  const latestByAccount = new Map<string, string>();
  for (const row of rows) {
    if (row.latestDay) latestByAccount.set(row.accountId, row.latestDay);
  }
  return latestByAccount;
}

/** 取得指定卡片的有效繳款窗口，含可能與入帳重疊的相鄰帳期。 */
export async function listCreditCardBillsForMatching(
  db: D1Database,
  cardIds: string[],
) {
  if (cardIds.length === 0) return [];
  const due = sql`date(substr(${bill.paymentDueDate}, 1, 10))`;
  const closing = sql`date(substr(${bill.statementClosingDate}, 1, 10))`;
  const from = sql<string>`CASE WHEN ${due} IS NULL OR ${closing} <= ${due}
    THEN ${closing} ELSE date(${due}, '-25 days') END`;
  const to = sql<string>`coalesce(date(${due}, '+7 days'), date(${closing}, '+35 days'))`;
  return createDrizzle(db)
    .select({
      id: bill.id,
      accountId: bill.accountId,
      currency: bill.currency,
      statementAmount: bill.statementAmount,
      paidAmount: bill.paidAmount,
      from: from.as("payment_from"),
      to: to.as("payment_to"),
    })
    .from(bill)
    .where(
      and(
        sql`${bill.accountId} IN (SELECT value FROM json_each(${JSON.stringify(cardIds)}))`,
        sql`(${bill.statementAmount} > 0 OR ${bill.paidAmount} > 0)`,
        sql`${from} <= ${to}`,
      ),
    )
    .all();
}

export async function listCreditCardBills(
  db: D1Database,
  limit: number,
  cursor?: CreditCardBillPageCursor,
) {
  return createDrizzle(db)
    .select(creditCardBillColumns)
    .from(bill)
    .innerJoin(billAccount, eq(billAccount.id, bill.accountId))
    .where(
      cursor
        ? sql`(
            ${bill.billingPeriod} < ${cursor.billingPeriod}
            OR (
              ${bill.billingPeriod} = ${cursor.billingPeriod}
              AND (${bill.accountId}, ${bill.id}) > (${cursor.accountId}, ${cursor.id})
            )
          )`
        : undefined,
    )
    .orderBy(desc(bill.billingPeriod), asc(bill.accountId), asc(bill.id))
    .limit(limit)
    .all();
}

export async function listCreditCardBillsInRange(
  db: D1Database,
  range: MonthDateRange,
) {
  return createDrizzle(db)
    .select(creditCardBillColumns)
    .from(bill)
    .innerJoin(billAccount, eq(billAccount.id, bill.accountId))
    .where(
      and(
        sql`${bill.billingPeriod} >= substr(${range.from}, 1, 7)`,
        sql`${bill.billingPeriod} < substr(${range.to}, 1, 7)`,
      ),
    )
    .orderBy(desc(bill.billingPeriod), asc(bill.accountId), asc(bill.id))
    .all();
}

/** 信用卡／貸款的銀行自動扣繳資料與使用者手動指定的扣款帳戶。 */
export async function listPaymentAccountSources(db: D1Database) {
  return createDrizzle(db)
    .select({
      id: account.id,
      autopayStatus: sql<"enabled" | "none" | null>`${account.autopayStatus}`,
      autopayBankCode: account.autopayBankCode,
      autopayAccountLast4: account.autopayAccountLast4,
      autopayAccountSourceId: account.autopayAccountSourceId,
      overrideAccountId: paymentOverride.accountId,
      // 指定的帳戶已合併到其他來源的同一帳戶時，改用實際顯示的那一份。
      overridePaymentAccountId: sql<string | null>`COALESCE(
        (SELECT payer.canonical_account_id FROM bank_accounts payer
         WHERE payer.id = ${paymentOverride.paymentAccountId}),
        ${paymentOverride.paymentAccountId}
      )`.as("overridePaymentAccountId"),
    })
    .from(account)
    .leftJoin(paymentOverride, eq(paymentOverride.accountId, account.id))
    .where(
      and(
        isNull(account.canonicalAccountId),
        isNull(account.inactiveAt),
        sql`${account.accountType} IN ('credit', 'loan')`,
      ),
    )
    .all();
}

export async function savePaymentAccountOverride(
  db: D1Database,
  accountId: string,
  paymentAccountId: string | null,
  now: string,
) {
  await createDrizzle(db)
    .insert(bankAccountPaymentAccounts)
    .values({ accountId, paymentAccountId, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: bankAccountPaymentAccounts.accountId,
      set: { paymentAccountId, updatedAt: now },
    });
}

export async function deletePaymentAccountOverride(
  db: D1Database,
  accountId: string,
) {
  await createDrizzle(db)
    .delete(bankAccountPaymentAccounts)
    .where(eq(bankAccountPaymentAccounts.accountId, accountId));
}
