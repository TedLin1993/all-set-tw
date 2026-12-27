import {
  activityDateKey,
  AUTO_INVOICE_MATCH_CONTEXT_DAYS,
  buildActivityItems,
  deduplicateBankTransactions,
  isActivityDateTime,
  isManualInvoiceMatchCandidate,
  invoiceRuleSummary,
  matchInvoicesToTransactions,
} from "@taiwan-fin-hub/shared";
import { getBankRange, getBankTransactionsByIds } from "../bank/service";
import { getInvestmentTransactionsRange } from "../investments/service";
import { getInvoicesByIds, getInvoicesRange } from "../invoices/service";
import type { MonthDateRange } from "../../platform/month-range";
import {
  findLinkedInvoiceId,
  findMappingInvoice,
  findMappingTransaction,
  listInvoiceMatchingRules,
  listInvoiceTransactionPreferences,
  shiftDate,
  upsertInvoiceTransactionPreference,
} from "./repository";

export class MappingInvoiceNotFoundError extends Error {}
export class MappingTransactionNotFoundError extends Error {}
export class MappingTransactionUnavailableError extends Error {}
export class MappingDateMismatchError extends Error {}
export class InvalidMappingRuleError extends Error {}
export class MappingTransactionNotExpenseError extends Error {}

type LinkPreference = {
  invoiceId: string;
  transactionId: string | null;
  decision: "linked" | "separate";
};

/** 自動跨日配對需要的讀取範圍：前後各多讀判斷唯一性所需的天數。 */
export function withInvoiceMatchContext(range: MonthDateRange): MonthDateRange {
  return {
    from: shiftDate(range.from, -AUTO_INVOICE_MATCH_CONTEXT_DAYS),
    to: shiftDate(range.to, AUTO_INVOICE_MATCH_CONTEXT_DAYS),
  };
}

/** 與 withInvoiceMatchContext 相同，供以個別日期讀取的呼叫端使用。 */
export function invoiceMatchContextDays(days: Iterable<string>) {
  const context = new Set<string>();
  for (const day of days)
    for (
      let offset = -AUTO_INVOICE_MATCH_CONTEXT_DAYS;
      offset <= AUTO_INVOICE_MATCH_CONTEXT_DAYS;
      offset += 1
    )
      context.add(shiftDate(day, offset));
  return [...context].sort();
}

/** 銀行交易的台北活動日期。 */
export function bankActivityDay(transaction: {
  authorizedAt?: string | null;
  postedDate?: string | null;
}) {
  return activityDateKey({
    date: transaction.authorizedAt ?? transaction.postedDate ?? "",
    dateHasTime: isActivityDateTime(transaction.authorizedAt ?? undefined),
    source: "bank",
  });
}

/**
 * 手動配對可跨越數十天，不靠放寬日期範圍；依 linked 紀錄補讀不在本批資料中的另一端，讓配對結果不受讀取日期範圍影響。
 * 補讀的資料只供配對，呼叫端仍須依自己的範圍篩選要呈現的活動。
 */
export async function loadLinkedCounterparts(
  db: D1Database,
  transactions: ReadonlyArray<{ id: string }>,
  invoices: ReadonlyArray<{ id: string }>,
  preferences: ReadonlyArray<LinkPreference>,
) {
  const transactionIds = new Set(transactions.map(({ id }) => id));
  const invoiceIds = new Set(invoices.map(({ id }) => id));
  const missingTransactionIds: string[] = [];
  const missingInvoiceIds: string[] = [];
  for (const { invoiceId, transactionId, decision } of preferences) {
    if (decision !== "linked" || !transactionId) continue;
    const hasTransaction = transactionIds.has(transactionId);
    const hasInvoice = invoiceIds.has(invoiceId);
    if (hasTransaction && !hasInvoice) missingInvoiceIds.push(invoiceId);
    if (hasInvoice && !hasTransaction)
      missingTransactionIds.push(transactionId);
  }
  const [linkedTransactions, linkedInvoices] = await Promise.all([
    getBankTransactionsByIds(db, missingTransactionIds),
    getInvoicesByIds(db, missingInvoiceIds),
  ]);
  return { transactions: linkedTransactions, invoices: linkedInvoices };
}

/**
 * 依活動頁相同步驟組出區間內的活動：補帳戶類型、去重、配對發票後建立項目。
 * 區間外的資料只供配對。呼叫端若只需要部分月份，應自行以活動日期篩選。
 */
export async function getActivityItemsInRange(
  db: D1Database,
  range: MonthDateRange,
) {
  const context = withInvoiceMatchContext(range);
  const [bank, invoiceRows, trades, preferences, rules] = await Promise.all([
    getBankRange(db, context),
    getInvoicesRange(db, context),
    getInvestmentTransactionsRange(db, range),
    listInvoiceTransactionPreferences(db),
    listInvoiceMatchingRules(db),
  ]);
  const linked = await loadLinkedCounterparts(
    db,
    bank.transactions,
    invoiceRows,
    preferences,
  );
  const invoices = [...invoiceRows, ...linked.invoices];
  const accounts = new Map(
    bank.accounts.map((account) => [
      String(account.id),
      { ...account, id: String(account.id) },
    ]),
  );
  const transactions = deduplicateBankTransactions(
    [...bank.transactions, ...linked.transactions].map((transaction) => ({
      ...transaction,
      accountType:
        transaction.accountType ??
        accounts.get(transaction.accountId)?.accountType,
    })),
  );
  const matches = matchInvoicesToTransactions(
    transactions,
    invoices,
    preferences,
    rules,
  );
  const inRange = (day: string) => day >= range.from && day < range.to;
  return buildActivityItems(
    transactions.filter((transaction) => inRange(bankActivityDay(transaction))),
    invoices.filter((invoice) =>
      inRange(
        activityDateKey({ date: invoice.invoiceDate, source: "invoice" }),
      ),
    ),
    trades,
    accounts,
    matches,
  );
}

export async function linkInvoiceToTransaction(
  db: D1Database,
  invoiceId: string,
  transactionId: string,
  summaryPrefix?: string,
) {
  const [invoice, transaction] = await Promise.all([
    findMappingInvoice(db, invoiceId),
    findMappingTransaction(db, transactionId),
  ]);
  if (!invoice) throw new MappingInvoiceNotFoundError();
  if (!transaction) throw new MappingTransactionNotFoundError();

  const isExpense =
    transaction.currency === "TWD" &&
    transaction.amount !== 0 &&
    (transaction.accountType === "credit" || transaction.amount < 0);
  if (!isExpense) throw new MappingTransactionNotExpenseError();

  if (!isManualInvoiceMatchCandidate(transaction, invoice))
    throw new MappingDateMismatchError();

  let rule;
  if (summaryPrefix !== undefined) {
    const prefix = summaryPrefix.trim();
    const sellerName = invoice.sellerName?.trim();
    if (
      !sellerName ||
      !prefix ||
      !invoiceRuleSummary(invoice, transaction).startsWith(prefix)
    )
      throw new InvalidMappingRuleError();
    rule = { sellerName, summaryPrefix: prefix };
  }

  const linkedInvoiceId = await findLinkedInvoiceId(db, transactionId);
  if (linkedInvoiceId && linkedInvoiceId !== invoiceId)
    throw new MappingTransactionUnavailableError();

  const now = new Date().toISOString();
  await upsertInvoiceTransactionPreference(
    db,
    {
      invoiceId,
      transactionId,
      decision: "linked",
      now,
    },
    rule,
  );
  return {
    invoiceId,
    transactionId,
    decision: "linked" as const,
    updatedAt: now,
  };
}

export async function keepInvoiceSeparate(db: D1Database, invoiceId: string) {
  if (!(await findMappingInvoice(db, invoiceId)))
    throw new MappingInvoiceNotFoundError();

  const now = new Date().toISOString();
  await upsertInvoiceTransactionPreference(db, {
    invoiceId,
    transactionId: null,
    decision: "separate",
    now,
  });
  return {
    invoiceId,
    transactionId: null,
    decision: "separate" as const,
    updatedAt: now,
  };
}
