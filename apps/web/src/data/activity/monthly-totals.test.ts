import { describe, expect, it } from "vitest";
import type { BankData, BankTransactionRow } from "@/data/bank/types";
import type {
  InvoiceSummaryRow,
  InvoiceTransactionPreference,
} from "@/data/invoices/types";
import { calculateMonthlyActivityTotals } from "./monthly-totals";
import { msUntilTaipeiMidnight, todayStr } from "@/shared/format/financial";

function transaction(
  input: Partial<BankTransactionRow> &
    Pick<BankTransactionRow, "id" | "amount">,
): BankTransactionRow {
  return {
    connectorId: "sinopac",
    accountId: "account-1",
    sourceId: input.id,
    postedDate: "2026-07-02",
    currency: "TWD",
    status: "posted",
    excludedFromCalculation: false,
    ...input,
  };
}

function invoice(
  input: Partial<InvoiceSummaryRow> & Pick<InvoiceSummaryRow, "id" | "amount">,
): InvoiceSummaryRow {
  return {
    connectorId: "einvoice",
    sourceId: input.id,
    invoiceNumber: input.id,
    invoiceDate: "2026-07-02",
    sellerName: "測試商家",
    ...input,
  };
}

describe("calculateMonthlyActivityTotals", () => {
  it("同期只比較到當日，各分類支出以全部正淨額分類計算占比", () => {
    const bank = {
      accounts: [],
      transactions: [
        transaction({
          id: "last",
          amount: -80,
          postedDate: "2026-06-02",
          classification: {
            categoryId: "40",
            label: "40",
            source: "system_rule",
          },
        }),
        transaction({ id: "later", amount: -50, postedDate: "2026-06-03" }),
        ...[40, 10, 20, 30].map((amount) =>
          transaction({
            id: String(amount),
            amount: -amount,
            classification: {
              categoryId: String(amount),
              label: String(amount),
              source: "system_rule",
            },
          }),
        ),
      ],
    };
    const summary = calculateMonthlyActivityTotals(
      "2026-07-02",
      bank,
      [],
      [],
      {},
    );
    expect(summary.previous).toEqual({ income: 0, expense: 80, net: -80 });
    expect(summary.elapsed.expense).toBe(100);
    expect(summary.expenses.map((row) => row.percentage)).toEqual([
      40, 30, 20, 10,
    ]);
    expect(summary.expenses.map((row) => row.delta)).toEqual([-40, 30, 20, 10]);
    expect(summary.savingsRate).toBeNull();
  });

  it("統計銀行、信用卡與未配對發票，並略過已排除活動", () => {
    const bank: BankData = {
      accounts: [
        {
          id: "account-1",
          connectorId: "sinopac",
          sourceId: "account-1",
          accountType: "deposit",
          currency: "TWD",
        },
        {
          id: "card-1",
          connectorId: "sinopac",
          sourceId: "card-1",
          accountType: "credit",
          currency: "TWD",
        },
      ],
      transactions: [
        transaction({ id: "salary", amount: 10_000 }),
        transaction({
          id: "card-expense",
          accountId: "card-1",
          amount: -1_200,
        }),
        transaction({
          id: "excluded",
          amount: -500,
          excludedFromCalculation: true,
        }),
      ],
    };

    expect(
      calculateMonthlyActivityTotals(
        "2026-07-31",
        bank,
        [
          invoice({ id: "unmatched", amount: 300 }),
          // 現金消費的發票提款時已計入，使用者排除後不重複列入支出。
          invoice({ id: "cash", amount: 80, excludedFromCalculation: true }),
        ],
        [],
        {},
      ),
    ).toMatchObject({ income: 10_000, expense: 1_500 });
  });

  it("已排除的發票配對交易後，改以交易的計算偏好為準", () => {
    const cardExpense = transaction({
      id: "card-expense",
      accountId: "card-1",
      amount: -1_200,
    });
    const matchedInvoice = invoice({
      id: "matched",
      amount: 1_200,
      excludedFromCalculation: true,
    });

    expect(
      calculateMonthlyActivityTotals(
        "2026-07-31",
        { accounts: [], transactions: [cardExpense] },
        [matchedInvoice],
        [
          {
            invoiceId: matchedInvoice.id,
            decision: "linked",
            transactionId: cardExpense.id,
            updatedAt: "2026-07-02T00:00:00.000Z",
          },
        ],
        {},
      ),
    ).toMatchObject({ income: 0, expense: 1_200 });
  });

  it("已配對發票不會重複列入支出", () => {
    const cardExpense = transaction({
      id: "card-expense",
      accountId: "card-1",
      amount: -1_200,
    });
    const matchedInvoice = invoice({ id: "matched", amount: 1_200 });
    const mappings: InvoiceTransactionPreference[] = [
      {
        invoiceId: matchedInvoice.id,
        decision: "linked",
        transactionId: cardExpense.id,
        updatedAt: "2026-07-02T00:00:00.000Z",
      },
    ];

    expect(
      calculateMonthlyActivityTotals(
        "2026-07-31",
        {
          accounts: [
            {
              id: "card-1",
              connectorId: "sinopac",
              sourceId: "card-1",
              accountType: "credit",
              currency: "TWD",
            },
          ],
          transactions: [cardExpense],
        },
        [matchedInvoice],
        mappings,
        {},
      ),
    ).toMatchObject({ income: 0, expense: 1_200 });

    // 先刷卡、隔月初才開發票：刷卡屬於上個月，補讀後發票不再計入本月。
    const earlyCard = { ...cardExpense, postedDate: "2026-06-29" };
    expect(
      calculateMonthlyActivityTotals(
        "2026-07-31",
        { accounts: [], transactions: [] },
        [matchedInvoice],
        mappings,
        {},
        [earlyCard],
      ),
    ).toMatchObject({ income: 0, expense: 0 });
  });

  it("退費扣減支出，不計入收入", () => {
    const refund = transaction({
      id: "refund",
      accountId: "card-1",
      amount: 900,
      classification: {
        categoryId: "transport",
        label: "交通",
        source: "system_rule",
        refund: true,
      },
    });

    expect(
      calculateMonthlyActivityTotals(
        "2026-07-31",
        {
          accounts: [],
          transactions: [
            transaction({ id: "ticket", accountId: "card-1", amount: -1_000 }),
            refund,
            transaction({ id: "salary", amount: 10_000 }),
          ],
        },
        [],
        [],
        {},
      ),
    ).toMatchObject({ income: 10_000, expense: 100, savingsRate: 99 });
  });

  it("缺少匯率的外幣交易不計入收支，有匯率時依匯率換算", () => {
    const bank: BankData = {
      accounts: [],
      transactions: [
        transaction({ id: "twd-income", amount: 5_000, currency: "TWD" }),
        transaction({ id: "usd-expense", amount: -100, currency: "USD" }),
        transaction({ id: "jpy-expense", amount: -10_000, currency: "JPY" }),
      ],
    };

    expect(
      calculateMonthlyActivityTotals("2026-07-31", bank, [], [], { USD: 32 }),
    ).toMatchObject({
      income: 5_000,
      expense: 3_200,
      savingsRate: null,
    });
    expect(
      calculateMonthlyActivityTotals("2026-07-31", bank, [], [], {}),
    ).toMatchObject({
      income: 5_000,
      expense: 0,
    });
  });
});

describe("todayStr", () => {
  it("以台北時區計算日期，不在凌晨 00:00–08:00 退回前一天", () => {
    expect(todayStr(new Date("2026-07-02T16:30:00.000Z"))).toBe("2026-07-03");
    expect(todayStr(new Date("2026-07-02T15:59:59.000Z"))).toBe("2026-07-02");
    expect(msUntilTaipeiMidnight(new Date("2026-07-02T15:59:59.000Z"))).toBe(
      1_000,
    );
    expect(msUntilTaipeiMidnight(new Date("2026-07-02T16:00:00.000Z"))).toBe(
      24 * 60 * 60 * 1000,
    );
  });
});
