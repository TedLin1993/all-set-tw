import type { BankData, BankTransactionRow } from "@/data/bank/types";
import type {
  InvoiceSummaryRow,
  InvoiceMatchingRule,
  InvoiceTransactionPreference,
} from "@/data/invoices/types";
import {
  activityDateKey,
  activityFlowTotalTwd,
  activityFlowAmountTwd,
  activityCategoryTotalsTwd,
  activityAmountTwd,
  buildActivityItems,
  type ActivityItem,
} from "@taiwan-fin-hub/shared";
import { shiftMonth } from "@/shared/date-range";
import {
  deduplicateBankTransactions,
  matchInvoicesToTransactions,
} from "./matching";

function totals(items: ActivityItem[], rates: Record<string, number>) {
  const income = activityFlowTotalTwd(items, "income", rates);
  const expense = activityFlowTotalTwd(items, "expense", rates);
  return { income, expense, net: income - expense };
}

/**
 * linkedTransactions 是區間外、但已與區間內發票連結的交易：只用來配對發票，
 * 本身屬於其他月份，不計入這個區間的收支。
 */
export function calculateMonthlyActivityTotals(
  today: string,
  bank: BankData,
  invoices: InvoiceSummaryRow[],
  mappings: InvoiceTransactionPreference[],
  rates: Record<string, number>,
  linkedTransactions: BankTransactionRow[] = [],
  rules: InvoiceMatchingRule[] = [],
) {
  const accounts = new Map(
    bank.accounts.map((account) => [account.id, account]),
  );
  const withAccountType = (transaction: BankTransactionRow) => ({
    ...transaction,
    accountType:
      transaction.accountType ??
      accounts.get(transaction.accountId)?.accountType,
  });
  const transactions = deduplicateBankTransactions(
    bank.transactions.map(withAccountType),
  );
  const matches = matchInvoicesToTransactions(
    [...transactions, ...linkedTransactions.map(withAccountType)],
    invoices,
    mappings,
    rules,
  );

  const month = today.slice(0, 7);
  const previousMonth = shiftMonth(month, -1);
  // 只比較同一日之前的紀錄，上月較短時自然涵蓋到月底。
  const previousEnd = previousMonth + today.slice(7);
  const current: ActivityItem[] = [];
  const elapsed: ActivityItem[] = [];
  const previous: ActivityItem[] = [];
  for (const item of buildActivityItems(
    transactions,
    invoices,
    [],
    accounts,
    matches,
  )) {
    if (item.excludedFromCalculation || item.amount == null) continue;
    const day = activityDateKey(item);
    if (day.startsWith(month)) {
      current.push(item);
      if (day <= today) elapsed.push(item);
    } else if (day.startsWith(previousMonth) && day <= previousEnd) {
      previous.push(item);
    }
  }
  const missingRate = (item: ActivityItem) =>
    activityAmountTwd(item, rates) == null;
  const categories = activityCategoryTotalsTwd(current, "expense", rates);
  const total = categories.reduce((sum, row) => sum + row.amount, 0);
  const monthly = totals(current, rates);
  const missingCurrentRate = current.some(missingRate);
  const missingPreviousRate = previous.some(missingRate);
  const comparable =
    previous.length > 0 && !missingCurrentRate && !missingPreviousRate;
  // 同期差額保留退款造成的負淨額，分類占比則沿用正淨額。
  const changes = new Map<string, number>();
  for (const items of [elapsed, previous]) {
    const sign = items === elapsed ? 1 : -1;
    for (const item of items) {
      const expense = activityFlowAmountTwd(item, "expense", rates);
      changes.set(
        item.category,
        (changes.get(item.category) ?? 0) + sign * expense,
      );
    }
  }
  const expenses = categories.map((row) => ({
    ...row,
    percentage: (100 * row.amount) / total,
    delta: comparable ? (changes.get(row.category) ?? 0) : null,
  }));
  return {
    ...monthly,
    savingsRate:
      monthly.income > 0 && !missingCurrentRate
        ? (100 * monthly.net) / monthly.income
        : null,
    elapsed: totals(elapsed, rates),
    previous: previous.length ? totals(previous, rates) : null,
    missingCurrentRate,
    missingPreviousRate,
    expenses,
  };
}
