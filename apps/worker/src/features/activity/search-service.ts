import {
  activityAmountTwd,
  canUseRecurringSource,
  activityDateKey,
  buildActivityItems,
  compareActivityItems,
  deduplicateBankTransactions,
  filterActivities,
  isActivityDateTime,
  matchInvoicesToTransactions,
  type ActivityItem,
  type ActivityOrderKey,
} from "@taiwan-fin-hub/shared";
import { z } from "zod";
import { getExchangeRates } from "../exchange-rates/service";
import { listBankAccounts } from "../bank/repository";
import { normalizeBankAccountDisplay } from "../bank/display";
import { getBankRange } from "../bank/service";
import { listInvoiceItems } from "../invoices/repository";
import { getInvoicesRange } from "../invoices/service";
import { getInvestmentTransactionsRange } from "../investments/service";
import { encodePageCursor } from "../../platform/http";
import {
  listInvoiceMatchingRules,
  listInvoiceTransactionPreferences,
} from "./repository";
import { loadLinkedCounterparts } from "./service";
import {
  DAY_BATCH_SIZE,
  findActivitySearchDays,
  type ActivitySearchInput,
} from "./search-repository";

const PAGE_SIZE = 30;

/** 搜尋分頁 cursor 的內容；網頁版 API 與 MCP 共用。 */
export const activitySearchCursorSchema = z.object({
  id: z.string().min(1),
  source: z.enum(["bank", "card", "invoice", "investment"]),
  date: z.string().min(1).max(64),
  dateHasTime: z.boolean().optional(),
});

export async function searchActivity(
  db: D1Database,
  input: ActivitySearchInput,
  cursor?: ActivityOrderKey,
) {
  const filterAmount = input.minAmount != null || input.maxAmount != null;
  const [accountRows, preferences, rules, rateRows] = await Promise.all([
    listBankAccounts(db),
    listInvoiceTransactionPreferences(db),
    listInvoiceMatchingRules(db),
    filterAmount ? getExchangeRates(db) : [],
  ]);
  const rates = Object.fromEntries(
    rateRows.map((rate) => [rate.currency, rate.rateTwd]),
  );
  function matchesFilters(item: ActivityItem) {
    if (input.cashFlowInclusion && input.cashFlowInclusion !== "all") {
      if (
        item.source === "investment" ||
        Boolean(item.excludedFromCalculation) !==
          (input.cashFlowInclusion === "excluded")
      )
        return false;
    }
    if (!filterAmount) return true;
    const amount = activityAmountTwd(item, rates);
    return (
      amount != null &&
      Math.abs(amount) >= (input.minAmount ?? 0) &&
      (input.maxAmount == null || Math.abs(amount) <= input.maxAmount)
    );
  }
  const accounts = accountRows.map(normalizeBankAccountDisplay);
  const accountMap = new Map(
    accounts.map((account) => [
      String(account.id),
      { ...account, id: String(account.id) },
    ]),
  );
  const matchingAccountIds = accounts
    .filter((account) =>
      [account.institutionName, account.accountName, account.accountLast4]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(input.q.toLowerCase()),
    )
    .map((account) => String(account.id));
  const bankTransactions: Awaited<
    ReturnType<typeof getBankRange>
  >["transactions"] = [];
  const invoices: Awaited<ReturnType<typeof getInvoicesRange>> = [];
  const trades: Awaited<ReturnType<typeof getInvestmentTransactionsRange>> = [];
  const matches: ActivityItem[] = [];
  let beforeDay = cursor ? activityDateKey(cursor) : undefined;
  let inclusive = Boolean(cursor);
  while (matches.length <= PAGE_SIZE) {
    const candidates = await findActivitySearchDays(
      db,
      input,
      matchingAccountIds,
      beforeDay,
      inclusive,
    );
    const days = candidates.slice(0, DAY_BATCH_SIZE);
    if (!days.length) break;
    const range = { from: days.at(-1)!, to: days[0] }; // Exact day selection is used below.
    const [bank, invoiceBatch, tradeBatch] = await Promise.all([
      getBankRange(db, range, days, accountRows),
      getInvoicesRange(db, range, days),
      getInvestmentTransactionsRange(db, range, days),
    ]);
    // 跨日手動配對的另一端只補讀來配對；它的活動屬於另一個日期，由該日期呈現。
    const linked = await loadLinkedCounterparts(
      db,
      bank.transactions,
      invoiceBatch,
      preferences,
    );
    const linkedTransactionIds = new Set(
      linked.transactions.map(({ id }) => id),
    );
    const linkedInvoiceIds = new Set(linked.invoices.map(({ id }) => id));
    const transactions = deduplicateBankTransactions([
      ...bank.transactions,
      ...linked.transactions,
    ]);
    const batchInvoices = [...invoiceBatch, ...linked.invoices];
    const invoiceMatches = matchInvoicesToTransactions(
      transactions,
      batchInvoices,
      preferences,
      rules,
    );
    const items = buildActivityItems(
      transactions,
      batchInvoices,
      tradeBatch,
      accountMap,
      invoiceMatches,
    );
    if (input.q && batchInvoices.length)
      await attachMatchingInvoiceLines(db, items, input.q);
    const eligible = input.recurringOnly
      ? new Set(transactions.filter(canUseRecurringSource).map((t) => t.id))
      : undefined;
    matches.push(
      ...filterActivities(items, {
        month: "",
        search: input.q,
        from: input.from,
        to: input.to,
        source: input.source ?? "all",
        flow: input.flow ?? "all",
        categoryId: input.category,
        category: null,
      }).filter(
        (item) =>
          !(
            item.transactionId && linkedTransactionIds.has(item.transactionId)
          ) &&
          !(item.source === "invoice" && linkedInvoiceIds.has(item.id)) &&
          (!eligible ||
            (item.transactionId && eligible.has(item.transactionId))) &&
          matchesFilters(item) &&
          (!input.categoryLabel || item.category === input.categoryLabel) &&
          (!cursor || compareActivityItems(item, cursor) > 0),
      ),
    );
    bankTransactions.push(...transactions);
    invoices.push(...batchInvoices);
    trades.push(...tradeBatch);
    if (candidates.length <= DAY_BATCH_SIZE) break;
    beforeDay = days.at(-1);
    inclusive = false;
  }
  matches.sort(compareActivityItems);
  const items = matches.slice(0, PAGE_SIZE);
  const last = items.at(-1);
  const selectedDays = new Set(items.map(activityDateKey));
  const itemTransactionIds = new Set(items.map((item) => item.transactionId));
  const itemInvoiceIds = new Set(items.map((item) => item.invoiceId));
  return {
    items,
    bank: {
      accounts,
      transactions: bankTransactions.filter(
        (t) =>
          itemTransactionIds.has(t.id) ||
          selectedDays.has(
            activityDateKey({
              date: t.authorizedAt ?? t.postedDate ?? "",
              dateHasTime: isActivityDateTime(t.authorizedAt ?? undefined),
              source: "bank",
            }),
          ),
      ),
    },
    invoices: invoices.filter(
      (i) =>
        itemInvoiceIds.has(i.id) ||
        selectedDays.has(
          activityDateKey({ date: i.invoiceDate, source: "invoice" }),
        ),
    ),
    trades: trades.filter((t) =>
      selectedDays.has(
        activityDateKey({
          date: t.tradeDate ?? t.postedDate ?? "",
          source: "investment",
        }),
      ),
    ),
    nextCursor:
      matches.length > PAGE_SIZE && last
        ? encodePageCursor({
            id: last.id,
            source: last.source,
            date: last.date,
            dateHasTime: last.dateHasTime,
          })
        : null,
  };
}

export async function attachMatchingInvoiceLines(
  db: D1Database,
  items: ActivityItem[],
  query: string,
) {
  const byInvoice = new Map(
    items.flatMap((item) =>
      item.invoiceId ? [[item.invoiceId, item] as const] : [],
    ),
  );

  const lines = await listInvoiceItems(db, [...byInvoice.keys()], query);
  for (const { invoiceId, description, quantity, unitPrice, amount } of lines) {
    const item = byInvoice.get(invoiceId);
    if (item)
      (item.matchedInvoiceLines ??= []).push({
        description,
        quantity,
        unitPrice,
        amount,
      });
  }
}
