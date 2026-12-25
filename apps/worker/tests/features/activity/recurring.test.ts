import { expect, it } from "vitest";
import { type BankTransactionResponse as BankTransactionRow } from "@taiwan-fin-hub/shared";
import {
  detectRecurring as detect,
  recurringSummary,
  type RecurringMerchantJudgment,
} from "../../../src/features/activity/recurring";

type Judgments = ReadonlyMap<string, RecurringMerchantJudgment>;
/** 每個商家都判斷為定期支出，只驗證扣款規律。 */
const everyMerchant = {
  get: () => ({ recurring: true, name: null }),
} as unknown as Judgments;
const detectRecurring = (
  data: Parameters<typeof detect>[0],
  today: string,
  previous?: Parameters<typeof detect>[3],
  preferences?: Parameters<typeof detect>[4],
  judgments = everyMerchant,
) => detect(data, today, judgments, previous, preferences);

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
  expect(items[0]).toMatchObject({ key: original.key, next: "2026-05-07" });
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
    monthly: 2700,
    remaining: 5400,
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
  // 固定轉帳不經 AI 判斷，需連續三期金額相近。
  const unjudged = (rows: BankTransactionRow[]) =>
    detect({ accounts: [], transactions: rows }, today, new Map());
  expect(unjudged(transactions)).toHaveLength(1);
  expect(unjudged(transactions.slice(1))).toEqual([]);
  expect(
    unjudged([...transactions.slice(0, 2), { ...transactions[2], amount: -9 }]),
  ).toEqual([]);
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
  const second = charges(dates, { amount: -250 }).map((t) => ({
    ...t,
    id: "second" + t.id,
  }));
  const transactions = [...charges(dates), ...second];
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
    { accounts: [], transactions: second },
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

  const third = charges(dates, { accountId: "third", amount: -250 }).map(
    (t) => ({ ...t, id: "third" + t.id }),
  );
  const mixed = detectRecurring(
    { accounts: [], transactions: [...first, ...second, ...third] },
    today,
  );
  expect(new Set(mixed.map((item) => item.key)).size).toBe(3);
  expect(recurringSummary(mixed, {}, {}, today).monthly).toBe(610);
  // 另一個金額的方案並存時，換卡前後的同額扣款仍只算一份。
  const switched = detectRecurring(
    { accounts: [], transactions: [first[0], second[1], second[2], ...third] },
    today,
  );
  expect(recurringSummary(switched, {}, {}, today).monthly).toBe(430);

  // 舊鍵來自已停用帳戶，兩個並存方案都曾被歸入該鍵。
  const oldKey = JSON.stringify(["old", "TWD", "測試月刊"]);
  const prior = [{ ...alternating[0], key: oldKey }];
  const prefs = { [oldKey]: { excluded: true } };
  const data = { accounts: [], transactions: [...second, ...first] };
  const split = detectRecurring(data, today, prior, prefs);
  expect(recurringSummary(split, prefs, {}, today)).toMatchObject({
    monthly: 180,
    excluded: [{ key: oldKey, accountId: "primary" }],
    active: [{ accountId: "second" }],
  });
  expect(detectRecurring(data, today, split, prefs)).toEqual(split);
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
      { key, amount: 500, accountId: "replacement", next },
    ]);
    expect(items[0].history).toHaveLength(transactions.length);
  }
});

const judged = new Map([["測試月刊", { recurring: true, name: "月刊" }]]);
const analyzeJudged = (
  rows: [date: string, amount: number, accountId?: string][],
  previous: ReturnType<typeof detectRecurring> = [],
  judgments: Judgments = judged,
) =>
  detectRecurring(
    {
      accounts: [],
      transactions: rows.map(([date, amount, accountId = "primary"]) => ({
        ...charges([date], { amount: -amount, accountId })[0],
        id: date + amount + accountId,
      })),
    },
    rows
      .map(([date]) => date)
      .sort()
      .at(-1)!,
    previous,
    {},
    judgments,
  );

it("AI 判斷為定期支出時滿兩期列入，金額與扣款日跟隨最近一期且沿用追蹤鍵", () => {
  const rows: Parameters<typeof analyzeJudged>[0] = [["2026-01-05", 640]];
  expect(analyzeJudged(rows)).toEqual([]);
  rows.push(["2026-02-05", 3200]);
  expect(analyzeJudged(rows, [], new Map())).toEqual([]);
  let items = analyzeJudged(rows);
  // 尚未判斷的商家只保留原本已追蹤的項目，判斷為否時移除。
  expect(analyzeJudged(rows, items, new Map())).toMatchObject([
    { key: items[0].key, name: "測試月刊" },
  ]);
  expect(
    analyzeJudged(
      rows,
      items,
      new Map([["測試月刊", { recurring: false, name: null }]]),
    ),
  ).toEqual([]);
  expect(items).toMatchObject([
    {
      name: "月刊",
      originalName: "測試月刊",
      kind: "訂閱服務",
      amount: 3200,
      interval: 1,
      next: "2026-03-05",
      priceChanged: true,
    },
  ]);
  const { key } = items[0];
  // 匯率造成的小幅差異不提示變價。
  for (const [date, amount, priceChanged] of [
    ["2026-03-05", 645, true],
    ["2026-04-05", 638, false],
  ] as const) {
    rows.push([date, amount]);
    items = analyzeJudged(rows, items);
    expect(items).toMatchObject([{ key, amount, priceChanged }]);
  }
  // 月中升級並改扣款日：新方案滿兩期後接續，不與舊方案重複計算。
  rows.push(["2026-04-18", 3200]);
  expect(analyzeJudged(rows, items)).toMatchObject([
    { key, amount: 638, next: "2026-05-05" },
  ]);
  rows.push(["2026-05-18", 3230]);
  items = analyzeJudged(rows, items);
  expect(items).toMatchObject([{ key, amount: 3230, next: "2026-06-18" }]);
  expect(items[0].history).toHaveLength(6);
});

it("尚未判斷時不新增方案，AI 判斷為否時仍保留已合併手動項目者", () => {
  const tracked = charges(["2026-02-10", "2026-03-10", "2026-04-10"]);
  const data = { accounts: [], transactions: tracked };
  const previous = detectRecurring(data, "2026-04-11");
  const withNewPlan = {
    accounts: [],
    transactions: [
      ...tracked,
      ...charges(["2026-03-20", "2026-04-20"], { amount: -250 }),
    ],
  };
  const amounts = (judgments: Judgments, preferences = {}) =>
    detect(withNewPlan, "2026-04-21", judgments, previous, preferences).map(
      (item) => item.amount,
    );
  const rejected = {
    get: () => ({ recurring: false, name: null }),
  } as unknown as Judgments;
  const merged = { [previous[0].key]: { manualId: "manual" } };
  expect(amounts(everyMerchant)).toEqual([180, 250]);
  expect(amounts(new Map())).toEqual([180]);
  expect(amounts(rejected)).toEqual([]);
  expect(amounts(rejected, merged)).toEqual([180]);
});

it("生活帳單金額浮動時取最近四期平均，固定費率調整後採新金額", () => {
  const bill = (amounts: number[]) =>
    detectRecurring(
      {
        accounts: [],
        transactions: amounts.map((amount, i) => ({
          ...charges([`2026-0${i + 1}-10`], { amount: -amount })[0],
          id: "bill" + i,
          classification: {
            categoryId: "utilities",
            label: "生活繳費",
            source: "system_rule",
            excludedFromCalculation: false,
          },
        })),
      },
      `2026-0${amounts.length}-10`,
    )[0];
  expect(bill([900, 1000, 1200, 3800, 4000])).toMatchObject({
    amount: 2500,
    variable: true,
    priceChanged: false,
  });
  expect(bill([500, 500, 500, 700])).toMatchObject({
    amount: 700,
    variable: false,
    priceChanged: true,
  });
});

it("AI 訂閱的雙月、月底扣款與漏扣一期仍推估正確週期", () => {
  expect(
    analyzeJudged([
      ["2026-01-10", 300],
      ["2026-03-10", 300],
    ]),
  ).toMatchObject([{ interval: 2, next: "2026-05-10" }]);
  expect(
    analyzeJudged([
      ["2026-01-31", 300],
      ["2026-02-28", 300],
    ]),
  ).toMatchObject([{ interval: 1, next: "2026-03-31" }]);
  expect(
    analyzeJudged([
      ["2026-01-10", 300],
      ["2026-02-10", 300],
      ["2026-03-10", 300],
      ["2026-05-10", 300],
    ]),
  ).toMatchObject([{ interval: 1, next: "2026-06-10" }]);
});

it("AI 訂閱同時扣兩份時分開計算，單次購買不影響預估", () => {
  const rows: Parameters<typeof analyzeJudged>[0] = [
    ["2026-01-05", 640],
    ["2026-01-05", 3200, "second"],
    ["2026-02-05", 3190, "second"],
    ["2026-02-05", 645],
  ];
  let items = analyzeJudged(rows);
  expect(new Set(items.map((item) => item.amount))).toEqual(
    new Set([645, 3190]),
  );
  const keys = new Map(items.map((item) => [item.accountId, item.key]));
  expect(new Set(keys.values()).size).toBe(2);
  // 金額隨匯率改變後，兩份訂閱各自沿用原本的鍵。
  rows.push(["2026-03-05", 3225, "second"], ["2026-03-05", 651]);
  items = analyzeJudged(rows, items);
  expect(new Map(items.map((item) => [item.accountId, item.key]))).toEqual(
    keys,
  );

  // 同帳戶、同金額的兩份訂閱也要有不同的鍵。
  const twins = analyzeJudged([
    ["2026-01-05", 640],
    ["2026-01-18", 640],
    ["2026-02-05", 640],
    ["2026-02-18", 640],
  ]);
  expect(new Set(twins.map((item) => item.key)).size).toBe(2);

  expect(
    analyzeJudged([
      ["2026-01-05", 30],
      ["2026-02-05", 30],
      ["2026-03-05", 30],
      ["2026-03-06", 990],
    ]),
  ).toMatchObject([
    { amount: 30, next: "2026-04-05", additionalCharges: [{ amount: 990 }] },
  ]);
  // 消費過於頻繁的商家即使誤判為訂閱也不列入。
  expect(
    analyzeJudged(
      ["01", "02"].flatMap((month) =>
        ["03", "09", "16", "24"].map((day): [string, number] => [
          `2026-${month}-${day}`,
          Number(day) * 10,
        ]),
      ),
    ),
  ).toEqual([]);
});
