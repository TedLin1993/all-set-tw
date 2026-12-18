import { expect, it } from "vitest";
import { type BankTransactionResponse as BankTransactionRow } from "@taiwan-fin-hub/shared";
import {
  detectRecurring,
  recurringSummary,
} from "../../../src/features/activity/recurring";

function charges(
  dates: string[],
  overrides: Partial<BankTransactionRow> = {},
): BankTransactionRow[] {
  return dates.map((date, i) => ({
    id: date + i,
    connectorId: "fixture",
    accountId: "primary",
    sourceId: date + i,
    postedDate: date,
    status: "posted",
    description: "測試月刊",
    currency: "TWD",
    amount: -180,
    excludedFromCalculation: false,
    ...overrides,
  }));
}
const dates = ["2025-12-31", "2026-01-31", "2026-02-28"];
it("商家網址緊接兩段地名時，提前一天入帳仍計入原訂閱", () => {
  const transactions = charges(["2026-01-08", "2026-02-08", "2026-03-08"], {
    description: "Example.comO1234 New Yo",
  });
  const [original] = detectRecurring(
    { accounts: [], transactions },
    "2026-03-09",
  );
  transactions.push(
    ...charges(["2026-04-07"], { description: "Example.comNew Yo" }),
  );
  const items = detectRecurring({ accounts: [], transactions }, "2026-04-10");
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ key: original.key, next: "2026-05-08" });
  expect(items[0].history[0].date).toBe("2026-04-07");
});
it("同一期相近扣款只估一次，保留月底並排除手續費、互轉及排除項目", () => {
  const transactions = [
    ...charges(dates),
    ...charges(["2026-02-28"], { status: "pending" }),
    ...charges(["2026-01-31"], { amount: -181 }),
    ...charges(dates, { description: "境外手續費" }),
    ...charges(dates, { description: "測試匯款", transferPeerId: "peer" }),
    ...charges(dates, {
      description: "測試費用",
      excludedFromCalculation: true,
    }),
  ];
  const items = detectRecurring({ accounts: [], transactions }, "2026-03-01");
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    next: "2026-03-31",
    duplicate: true,
    additionalCharges: [
      { date: "2026-02-28", pending: true, amount: 180 },
      { date: "2026-01-31", pending: false, amount: 181 },
    ],
    amount: 180,
  });
  expect(items[0].history).toHaveLength(3);
  expect(items[0].history[0].pending).toBe(false);
});
it("雙月帳單按月攤提，本月待扣保留整期金額，缺匯率時不假設原幣等於台幣", () => {
  const transactions = charges(["2026-01-02", "2026-03-03", "2026-05-02"], {
    currency: "USD",
  });
  transactions[1].amount = -150;
  const today = "2026-07-01";
  const items = detectRecurring({ accounts: [], transactions }, today);
  expect(recurringSummary(items, {}, {}, today)).toMatchObject({
    monthly: 0,
    missing: ["USD"],
  });
  const account = {
    id: "primary",
    currency: "USD",
    connectorId: "fixture",
    sourceId: "test",
    asOfAt: "2026-11-06",
  };
  const data = { accounts: [account], transactions };
  expect(detectRecurring(data, "2026-11-05")[0]).toMatchObject({
    interval: 2,
    stopped: true,
  });
  expect(detectRecurring(data, "2026-11-06")).toEqual([]);
  expect(recurringSummary(items, {}, { USD: 30 }, today)).toMatchObject({
    monthly: 2550,
    remaining: 5100,
    count: 1,
  });
});
it("轉帳按遮罩收款對象比對，兩期未扣暫停、三期移除，恢復規律扣款後重新列出", () => {
  const transactions: BankTransactionRow[] = charges(dates).map((t, i) => ({
    ...t,
    description: "轉出 · 流水" + i + "****1234",
  }));
  const today = "2026-05-10";
  expect(
    detectRecurring({ accounts: [], transactions }, today)[0],
  ).toMatchObject({ kind: "固定轉帳", stopped: false });
  const analyze = (date: string, asOfAt = date) =>
    detectRecurring(
      {
        accounts: [
          {
            id: "primary",
            currency: "TWD",
            connectorId: "fixture",
            sourceId: "test",
            asOfAt,
          },
        ],
        transactions,
      },
      date,
    );
  expect(analyze("2026-05-03")[0].stopped).toBe(false);
  const items = analyze(today);
  expect(items[0].stopped).toBe(true);
  expect(recurringSummary(items, {}, {}, today).monthly).toBe(0);
  expect(analyze("2026-06-04", "2026-06-03")[0].stopped).toBe(true);
  expect(analyze("2026-06-03")[0].stopped).toBe(true);
  expect(analyze("2026-06-04")).toEqual([]);
  const resumed = charges(["2026-08-31", "2026-09-30", "2026-10-31"], {
    description: "轉出 · 流水****1234",
  });
  transactions.push(...resumed);
  expect(analyze("2026-11-01")).toMatchObject([
    { key: items[0].key, stopped: false, next: "2026-11-30" },
  ]);
});
it("同一代收商可有並存方案，單一方案變價不會重複估算", () => {
  const transactions = [...charges(dates), ...charges(dates, { amount: -250 })];
  expect(
    detectRecurring({ accounts: [], transactions }, "2026-03-01"),
  ).toHaveLength(2);
  const changed = charges(dates);
  changed[2].amount = -250;
  const today = "2026-03-01";
  const [item] = detectRecurring(
    { accounts: [], transactions: changed },
    today,
  );
  const plan = {
    id: "plan",
    name: "我的月刊",
    kind: "生活帳單" as const,
    amount: 180,
    interval: 1,
    next: "2026-03-05",
    accountId: null,
  };
  const prefs = { [item.key]: { manualId: plan.id } };
  const [original] = detectRecurring(
    { accounts: [], transactions: charges(dates) },
    today,
  );
  const split = detectRecurring(
    { accounts: [], transactions: [...transactions].reverse() },
    today,
    [original],
  );
  const excluded = recurringSummary(
    split,
    { [original.key]: { excluded: true } },
    {},
    today,
  );
  expect(excluded).toMatchObject({
    monthly: 250,
    excluded: [{ amount: 180 }],
    active: [{ amount: 250 }],
  });
  const [remaining] = detectRecurring(
    { accounts: [], transactions: charges(dates, { amount: -250 }) },
    today,
    split,
  );
  expect(remaining.key).toBe(excluded.active[0].key);
  const merged = (items: (typeof item)[]) =>
    recurringSummary(items, prefs, {}, today, [plan]);
  expect(merged(split).active.filter((entry) => entry.mergedKey)).toMatchObject(
    [{ amount: 180, mergedKey: plan.id }],
  );
  expect(merged([item])).toMatchObject({
    monthly: 250,
    remaining: 250,
    count: 1,
    suggestions: [],
    active: [
      {
        name: plan.name,
        kind: plan.kind,
        priceChanged: true,
        amount: 250,
        history: item.history,
        next: item.next,
      },
    ],
  });
  expect(merged([{ ...item, stopped: true }])).toMatchObject({
    monthly: 0,
    active: [],
    paused: [{ key: item.key }],
  });
  expect(merged([])).toMatchObject({
    monthly: 0,
    active: [],
    paused: [],
    excluded: [],
    suggestions: [],
    remaining: 0,
    count: 0,
  });
  expect(merged([{ ...item, amount: 300 }])).toMatchObject({
    monthly: 300,
    count: 1,
    active: [
      {
        key: item.key,
        mergedKey: plan.id,
        name: plan.name,
        kind: plan.kind,
        amount: 300,
      },
    ],
  });
});

it("手動年繳按月攤提，閏日短月調整不改變下一次閏年的日期", () => {
  const plan = {
    id: "annual",
    name: "虛構年費",
    amount: 12000,
    interval: 12,
    accountId: null,
    kind: "生活帳單" as const,
    next: "2024-02-29",
  };
  const summary = (date: string) => recurringSummary([], {}, {}, date, [plan]);
  expect(summary("2025-02-28")).toMatchObject({
    monthly: 1000,
    remaining: 12000,
    count: 1,
    active: [{ next: "2025-02-28", currency: "TWD" }],
  });
  expect(summary("2027-03-01")).toMatchObject({
    monthly: 1000,
    remaining: 0,
    count: 0,
    active: [{ next: "2028-02-29" }],
  });
});

it("跨帳戶輪流扣款延續原追蹤，換卡後保留排除設定", () => {
  const transactions = charges(dates);
  const today = "2026-06-01";
  const data = { accounts: [], transactions };
  const [original] = detectRecurring(data, today);
  transactions.push(...charges(["2026-03-31"], { accountId: "other" }));
  const items = detectRecurring(data, today, [original]);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    key: original.key,
    accountId: "other",
    next: "2026-04-30",
  });
  expect(items[0].history.map((r) => r.accountId)).toEqual([
    "other",
    "primary",
    "primary",
    "primary",
  ]);
  transactions.push(
    ...charges(["2026-04-30", "2026-05-31"], { accountId: "other" }),
  );
  const [stable] = detectRecurring(data, today, items);
  expect(stable.key).toBe(original.key);
  expect(stable.accountId).toBe("other");
  const parallel = charges(["2026-03-31", "2026-04-30", "2026-05-31"], {
    accountId: "third",
  }).map((t) => ({ ...t, id: "third" + t.id }));
  const prefs = { [original.key]: { excluded: true } };
  const split = detectRecurring(
    { accounts: [], transactions: [...transactions, ...parallel] },
    today,
    [stable],
    prefs,
  );
  expect(split.find((plan) => plan.accountId === "other")?.key).toBe(
    original.key,
  );
  expect(
    recurringSummary(split, prefs, {}, today).active.map(
      (plan) => plan.accountId,
    ),
  ).toEqual(["third"]);
  expect(
    recurringSummary(
      [stable],
      { [original.key]: { excluded: true } },
      {},
      today,
    ).monthly,
  ).toBe(0);
});
it("三期使用不同帳戶可辨認；同商家同額持續並存則分開計算", () => {
  const first = charges(dates);
  const second = charges(dates, { accountId: "second" }).map((t) => ({
    ...t,
    id: "second" + t.id,
  }));
  const today = "2026-03-01";
  const alternating = detectRecurring(
    {
      accounts: [],
      transactions: [first[0], second[1], { ...first[2], accountId: "third" }],
    },
    today,
  );
  expect(alternating).toHaveLength(1);
  const both = detectRecurring(
    { accounts: [], transactions: [...first, ...second] },
    today,
    alternating,
  );
  expect(new Set(both.map((item) => item.key)).size).toBe(2);
  expect(recurringSummary(both, {}, {}, today).monthly).toBe(360);
});

it("舊快照兩個帳戶先後扣款時保留有設定的追蹤鍵", () => {
  const today = "2026-06-01";
  const first = charges(dates);
  const second = charges(["2026-03-31", "2026-04-30", "2026-05-31"], {
    accountId: "replacement",
  });
  const old = [first, second].flatMap((transactions) =>
    detectRecurring({ accounts: [], transactions }, today),
  );
  const prefs = { [old[0].key]: { name: "自訂月刊" } };
  const merged = detectRecurring(
    { accounts: [], transactions: [...first, ...second] },
    today,
    old,
    prefs,
  );
  expect(merged).toHaveLength(1);
  expect(merged[0].key).toBe(old[0].key);
  expect(merged[0].history).toHaveLength(6);
});

it("配對過的新摘要可接續下期扣款，不重複計算", () => {
  const transactions = charges(dates);
  const [original] = detectRecurring(
    { accounts: [], transactions },
    "2026-03-01",
  );
  const [matched, later] = charges(["2026-03-30", "2026-04-30"], {
    description: "新版月刊",
  });
  const period = {
    decisionId: 1,
    key: original.key,
    due: "2026-03-31",
    transactionId: matched.id,
    charge: {
      date: "2026-03-30",
      accountId: matched.accountId,
      transactionId: matched.id,
      amount: 180,
      pending: false,
    },
  };
  const result = detectRecurring(
    { accounts: [], transactions: [...transactions, matched, later] },
    "2026-05-01",
    [original],
    {},
    [period],
  );
  expect(result).toMatchObject([{ key: original.key, next: "2026-05-31" }]);
  const summary = recurringSummary(
    result,
    {},
    {},
    "2026-05-01",
    [
      {
        id: "manual",
        name: "手動項目",
        kind: "訂閱服務",
        amount: 180,
        interval: 1,
        next: "2026-05-31",
        accountId: "primary",
        source: period.charge,
      },
    ],
    [period],
  );
  expect(summary.monthly).toBe(180);
  expect(summary.paused).toMatchObject([
    { key: "manual", sourceConflict: true },
  ]);
  expect(result[0].history.map((row) => row.date)).toEqual([
    "2026-04-30",
    "2026-03-30",
    ...dates.slice().reverse(),
  ]);
});

it("換卡調價後連續扣新價格仍沿用同一項，保留舊紀錄", () => {
  const transactions = charges(dates, { amount: -100 });
  const data = { accounts: [], transactions };
  let items = detectRecurring(data, "2026-03-01");
  const key = items[0].key;
  for (const [date, next] of [
    ["2026-03-31", "2026-04-30"],
    ["2026-04-30", "2026-05-31"],
    ["2026-05-31", "2026-06-30"],
  ]) {
    transactions.push(
      ...charges([date], { amount: -500, accountId: "replacement" }),
    );
    items = detectRecurring(data, date, items);
    expect(items).toMatchObject([
      { key, amount: 500, variable: false, accountId: "replacement", next },
    ]);
    expect(items[0].history).toHaveLength(transactions.length);
  }
});
