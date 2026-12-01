import {
  createDrizzle,
  bankAccountPaymentAccounts,
  bankAccounts,
  bankBalanceSnapshots,
  bankTransactionPreferences,
  bankTransactions,
  creditCardBills,
} from "../../db";
import { and, asc, desc, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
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
const bankTransactionDay = sql`CASE WHEN length(txn.authorized_at) > 10
  THEN COALESCE(date(txn.authorized_at, '+8 hours'), substr(txn.authorized_at, 1, 10))
  ELSE substr(COALESCE(txn.authorized_at, txn.posted_date), 1, 10) END`;

const visibleBankTransactionFilter = and(
  isNull(account.canonicalAccountId),
  sql`(${txn.status} <> 'pending' OR ${txn.matchedTransactionId} IS NULL)`,
);

// Alias-join selects keep sql`.as()` so D1 raw() column order matches Drizzle fields.
const bankTransactionColumns = {
  id: sql<string>`${txn.id}`.as("id"),
  connectorId: sql<string>`${txn.connectorId}`.as("connectorId"),
  accountId: sql<string>`${txn.accountId}`.as("accountId"),
  accountSourceId: sql<string>`${account.sourceId}`.as("accountSourceId"),
  accountName: sql<string>`${account.accountName}`.as("accountName"),
  cardLast4: sql<string | null>`${txn.cardLast4}`.as("cardLast4"),
  cardName: sql<string | null>`${txn.cardName}`.as("cardName"),
  institutionName: sql<string>`${account.institutionName}`.as(
    "institutionName",
  ),
  accountType: sql<string>`${account.accountType}`.as("accountType"),
  bankCode: sql<string>`${account.bankCode}`.as("bankCode"),
  accountLast4: sql<string>`${account.accountLast4}`.as("accountLast4"),
  sourceId: sql<string>`${txn.sourceId}`.as("sourceId"),
  transferPeerId: sql<string | null>`${txn.transferPeerId}`.as(
    "transferPeerId",
  ),
  postedDate: sql<string | null>`${txn.postedDate}`.as("postedDate"),
  authorizedAt: sql<string | null>`${txn.authorizedAt}`.as("authorizedAt"),
  amount: sql<number>`${txn.amount}`.as("amount"),
  currency: sql<string>`${txn.currency}`.as("currency"),
  description: sql<string | null>`${txn.description}`.as("description"),
  counterparty: sql<string | null>`${txn.counterparty}`.as("counterparty"),
  status: sql<"pending" | "posted">`${txn.status}`.as("status"),
  effectiveDate: sql<string>`${txn.effectiveDate}`.as("effectiveDate"),
  updatedAt: sql<string>`${txn.updatedAt}`.as("updatedAt"),
  calculationPreference: sql<
    number | null
  >`${preference.excludedFromCalculation}`.as("calculationPreference"),
  note: sql<string | null>`${preference.note}`.as("note"),
};

const creditCardBillColumns = {
  id: sql<string>`${bill.id}`.as("id"),
  connectorId: sql<string>`${bill.connectorId}`.as("connectorId"),
  accountId: sql<string>`${bill.accountId}`.as("accountId"),
  accountSourceId: sql<string>`${billAccount.sourceId}`.as("accountSourceId"),
  sourceId: sql<string>`${bill.sourceId}`.as("sourceId"),
  billingPeriod: sql<string>`${bill.billingPeriod}`.as("billingPeriod"),
  statementAmount: sql<number | null>`${bill.statementAmount}`.as(
    "statementAmount",
  ),
  minimumPayment: sql<number | null>`${bill.minimumPayment}`.as(
    "minimumPayment",
  ),
  paidAmount: sql<number | null>`${bill.paidAmount}`.as("paidAmount"),
  isPaid: sql<number | null>`${bill.isPaid}`.as("isPaid"),
  paymentDueDate: sql<string | null>`${bill.paymentDueDate}`.as(
    "paymentDueDate",
  ),
  statementClosingDate: sql<string | null>`${bill.statementClosingDate}`.as(
    "statementClosingDate",
  ),
  currency: sql<string>`${bill.currency}`.as("currency"),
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

export type CreditCardBillPageRow = {
  id: string;
  connectorId: string;
  accountId: string;
  accountSourceId: string;
  sourceId: string;
  billingPeriod: string;
  statementAmount: number | null;
  minimumPayment: number | null;
  paidAmount: number | null;
  isPaid: number | null;
  paymentDueDate: string | null;
  statementClosingDate: string | null;
  currency: string;
};

function bankTransactionQuery(db: D1Database) {
  return createDrizzle(db)
    .select(bankTransactionColumns)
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
      >`${account.loanCategory}`.as("loanCategory"),
      loanInterestRate: account.loanInterestRate,
      currency: account.currency,
      openedDate: account.openedDate,
      maturityDate: account.maturityDate,
      bankCode: account.bankCode,
      accountLast4: account.accountLast4,
      balance: balance.balance,
      availableBalance: balance.availableBalance,
      paymentDueDate: balance.paymentDueDate,
      statementClosingDate: balance.statementClosingDate,
      loanPaymentAmount: balance.loanPaymentAmount,
      loanPaymentStatus: sql<
        "scheduled" | "collection_incomplete" | null
      >`${balance.loanPaymentStatus}`.as("loanPaymentStatus"),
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

export async function listBankTransactions(
  db: D1Database,
  limit: number,
  cursor?: TransactionPageCursor,
  range?: MonthDateRange,
) {
  return bankTransactionQuery(db)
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
  return bankTransactionQuery(db)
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
  return bankTransactionQuery(db)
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

/** 信用卡端正向已入帳交易，供存款扣款與卡端繳款入帳雙向配對。 */
export async function listBankTransactionsForCardPaymentReceipts(
  db: D1Database,
  range: { from: string; to: string },
) {
  return bankTransactionQuery(db)
    .where(
      and(
        visibleBankTransactionFilter,
        eq(account.accountType, "credit"),
        eq(txn.status, "posted"),
        gt(txn.amount, 0),
        sql`(${bankTransactionDay}) >= ${range.from}`,
        sql`(${bankTransactionDay}) <= ${range.to}`,
      ),
    )
    .all();
}

/** 帳單或卡端入帳窗口內的存款負數交易，讓分頁與整月查詢的帳單認領結果一致。 */
export async function listDepositOutflowsForCardPaymentMatching(
  db: D1Database,
  range: { from: string; to: string },
) {
  return bankTransactionQuery(db)
    .where(
      and(
        visibleBankTransactionFilter,
        eq(txn.status, "posted"),
        lt(txn.amount, 0),
        sql`(${account.accountType} IS NULL OR ${account.accountType} NOT IN ('credit', 'loan', 'time_deposit', 'stored_value'))`,
        sql`(${bankTransactionDay}) >= ${range.from}`,
        sql`(${bankTransactionDay}) <= ${range.to}`,
      ),
    )
    .all();
}

/** 繳款窗口可能與指定日期重疊的信用卡帳單。 */
export async function listCreditCardBillsForMatching(
  db: D1Database,
  range: {
    dueFrom: string;
    dueTo: string;
    closingFrom: string;
    closingTo: string;
  },
) {
  return createDrizzle(db)
    .select(creditCardBillColumns)
    .from(bill)
    .innerJoin(billAccount, eq(billAccount.id, bill.accountId))
    .where(
      and(
        isNull(billAccount.canonicalAccountId),
        sql`(
          COALESCE(${bill.statementAmount}, 0) > 0
          OR COALESCE(${bill.paidAmount}, 0) > 0
          OR COALESCE(${bill.minimumPayment}, 0) > 0
        )`,
        sql`(
          (
            ${bill.paymentDueDate} IS NOT NULL
            AND substr(${bill.paymentDueDate}, 1, 10) >= ${range.dueFrom}
            AND substr(${bill.paymentDueDate}, 1, 10) <= ${range.dueTo}
          )
          OR (
            ${bill.statementClosingDate} IS NOT NULL
            AND substr(${bill.statementClosingDate}, 1, 10) >= ${range.closingFrom}
            AND substr(${bill.statementClosingDate}, 1, 10) <= ${range.closingTo}
          )
        )`,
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
      autopayStatus: sql<
        "enabled" | "none" | null
      >`${account.autopayStatus}`.as("autopayStatus"),
      autopayBankCode: account.autopayBankCode,
      autopayAccountLast4: account.autopayAccountLast4,
      autopayAccountSourceId: account.autopayAccountSourceId,
      overrideAccountId: paymentOverride.accountId,
      overridePaymentAccountId: paymentOverride.paymentAccountId,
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
