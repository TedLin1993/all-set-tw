import { z } from "zod";

const number = z.number();
const text = z.string();
const amount = number.nullable();
const strings = z.array(text);
const category = z.array(z.object({ category: text, amount: number }));
const month = {
  month: text,
  income: number,
  expense: number,
  expenseByCategory: category,
  incomeByCategory: category,
  excludedCount: number,
  missingExchangeRateCurrencies: strings,
};
const api = z.object({
  status: number,
  headers: z.record(text, text),
  body: z.unknown(),
});
const rows = z.array(z.looseObject({}));

export const output = {
  whoami: z.object({ email: text.nullable() }),
  get_financial_overview: z.object({
    currency: text,
    assets: number,
    creditCardDebt: number,
    loanDebt: number,
    netWorth: number,
    missingExchangeRateCurrencies: strings,
    dataQuality: z.object({
      incomplete: z.boolean(),
      debtBalancesComplete: z.boolean(),
      sources: z.array(
        z.object({
          connectorId: text,
          lastSuccessAt: text.nullable(),
          stale: z.boolean(),
        }),
      ),
    }),
  }),
  list_accounts: z.object({
    accounts: z.array(
      z.looseObject({ balance: amount, currency: text, asOf: text.nullable() }),
    ),
    manualAssets: z.array(
      z.looseObject({ name: text, currency: text, value: amount }),
    ),
  }),
  list_investment_holdings: z.object({
    holdings: z.array(
      z.looseObject({ marketValue: amount, quantity: amount, currency: text }),
    ),
    truncated: z.boolean(),
  }),
  get_monthly_cash_flow: z.object({
    currency: text,
    ...z.object(month).partial().shape,
    months: z.array(z.object(month)).optional(),
  }),
  analyze_activity: z.object({
    currency: text,
    flow: text,
    cashFlowInclusion: text,
    missingExchangeRateCurrencies: strings,
    totalGroups: number,
    nextOffset: number.nullable(),
    truncated: z.boolean(),
    groups: z.array(
      z.object({
        group: z.record(text, z.unknown()),
        sum: number.optional(),
        count: number.optional(),
        min: number.optional(),
        max: number.optional(),
        average: number.optional(),
      }),
    ),
  }),
  search_activity: z.object({
    items: z.array(
      z.looseObject({
        date: text,
        source: text,
        amount: amount,
        currency: text,
        category: text,
      }),
    ),
    truncated: z.boolean(),
    nextCursor: text.nullable(),
  }),
  get_upcoming_payments: z.object({
    payments: z.array(
      z.looseObject({
        name: text,
        state: text,
        amount: amount,
        currency: text,
        stale: z.boolean(),
      }),
    ),
    missingDueDate: rows,
  }),
  get_sync_status: z.object({
    results: z.array(
      z.looseObject({
        connectorId: text,
        runId: text.nullish(),
        running: z.boolean(),
        status: text.optional(),
        lastStatus: text.nullish(),
      }),
    ),
  }),
  sync_sources: z.object({
    results: z.array(
      z.object({
        connectorId: text,
        queued: z.boolean(),
        runId: text.optional(),
        error: z.object({ code: text, message: text }).optional(),
      }),
    ),
  }),
  record_manual_transactions: z.looseObject({
    transactions: z.array(
      z.object({ id: text, externalId: text, created: z.boolean() }),
    ),
    balance: number,
  }),
  list_api_endpoints: z.looseObject({
    usage: text,
    resources: rows.optional(),
    endpoints: rows.optional(),
  }),
  query_api: api,
  call_api: api,
};
