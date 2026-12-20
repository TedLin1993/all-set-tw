import {
  CASH_FLOW_INCLUSIONS,
  activityAmountTwd,
  activityDateKey,
  filterActivities,
  type ActivityItem,
} from "@taiwan-fin-hub/shared";
import { z } from "zod";
import { monthRangeQuerySchema } from "../../platform/month-range";
import { getActivityItemsInRange } from "../activity/service";
import { attachMatchingInvoiceLines } from "../activity/search-service";
import { getExchangeRates } from "../exchange-rates/service";

const isoDate = z.iso.date();
export const activityFilters = {
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("關鍵字，例如商家、品項、帳戶名稱或備註內容。"),
  category: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("分類名稱，須與結果的 category 完全相同，例如餐飲。"),
  from: isoDate.optional().describe("起始日期 YYYY-MM-DD（含）。"),
  to: isoDate.optional().describe("結束日期 YYYY-MM-DD（含）。"),
  source: z
    .enum(["all", "bank", "card", "invoice", "manual"])
    .optional()
    .describe(
      "bank 為存款帳戶、card 為信用卡、invoice 為電子發票、manual 為手動記錄的現金收支。",
    ),
  flow: z.enum(["all", "income", "expense"]).optional(),
  minAmount: z
    .number()
    .nonnegative()
    .optional()
    .describe("活動總額絕對值下限（新台幣，含）。"),
  maxAmount: z
    .number()
    .nonnegative()
    .optional()
    .describe("活動總額絕對值上限（新台幣，含）。"),
  cashFlowInclusion: z
    .enum(CASH_FLOW_INCLUSIONS)
    .optional()
    .describe(
      "all 查全部活動（搜尋預設），included 只查計入收支（分析預設），excluded 只查不計入收支。",
    ),
};

const dimension = z.enum([
  "month",
  "category",
  "account",
  "source",
  "merchant",
]);
const metric = z.enum(["sum", "count", "average", "min", "max"]);
export const analysisSchema = z
  .object({
    ...activityFilters,
    from: isoDate,
    to: isoDate,
    flow: z.enum(["income", "expense"]),
    groupBy: z
      .array(dimension)
      .max(dimension.options.length)
      .optional()
      .describe("可組合多個維度，省略時合計。"),
    metrics: z
      .array(metric)
      .min(1)
      .max(metric.options.length)
      .optional()
      .describe("省略時回傳所有指標，筆數含退款。"),
    orderBy: metric.optional().describe("預設按 sum 排序。"),
    direction: z.enum(["asc", "desc"]).optional().describe("預設由大到小。"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("最多回傳的組數，預設 30。"),
  })
  .refine(
    ({ from, to }) =>
      from <= to &&
      monthRangeQuerySchema.safeParse({
        from: from.slice(0, 7),
        to: to.slice(0, 7),
      }).success,
    "起日不得晚於迄日，最多涵蓋 12 個月份。",
  )
  .refine(
    ({ minAmount, maxAmount }) =>
      minAmount == null || maxAmount == null || minAmount <= maxAmount,
    "minAmount 不可大於 maxAmount。",
  );

type AnalysisInput = z.infer<typeof analysisSchema>;
type Dimension = z.infer<typeof dimension>;

function groupValue(item: ActivityItem, field: Dimension) {
  switch (field) {
    case "month":
      return activityDateKey(item).slice(0, 7);
    case "category":
      return item.category;
    case "source":
      return item.manual ? "manual" : item.source;
    case "merchant":
      return item.merchant ?? null;
    case "account":
      return item.source === "invoice"
        ? null
        : {
            institution: item.institutionName ?? null,
            name: item.accountName ?? null,
            last4: item.accountLast4 ?? null,
          };
  }
}

export async function analyzeActivities(db: D1Database, input: AnalysisInput) {
  const {
    from,
    to,
    flow,
    groupBy = [],
    metrics = metric.options,
    orderBy = "sum",
    limit = 30,
    cashFlowInclusion = "included",
  } = input;
  // 區間讀取的上限不含當日，跨日配對由 getActivityItemsInRange 補讀。
  const end = new Date(to);
  end.setUTCDate(end.getUTCDate() + 1);
  const range = { from, to: end.toISOString().slice(0, 10) };
  const [items, rateRows] = await Promise.all([
    getActivityItemsInRange(db, range),
    getExchangeRates(db),
  ]);
  const rates = Object.fromEntries(
    rateRows.map((rate) => [rate.currency, rate.rateTwd]),
  );
  if (input.query) await attachMatchingInvoiceLines(db, items, input.query);
  const matches = filterActivities(items, {
    from,
    to,
    month: "",
    search: input.query ?? "",
    source: input.source ?? "all",
    flow,
    category: null,
  });
  const missing = new Set<string>();
  const groups = new Map<
    string,
    {
      group: Partial<Record<Dimension, ReturnType<typeof groupValue>>>;
      sum: number;
      count: number;
      min: number;
      max: number;
    }
  >();
  for (const item of matches) {
    if (input.category && item.category !== input.category) continue;
    if (
      cashFlowInclusion !== "all" &&
      Boolean(item.excludedFromCalculation) !==
        (cashFlowInclusion === "excluded")
    )
      continue;
    const amount = activityAmountTwd(item, rates);
    if (amount == null) {
      missing.add(item.currency);
      continue;
    }
    if (
      Math.abs(amount) < (input.minAmount ?? 0) ||
      Math.abs(amount) > (input.maxAmount ?? Infinity)
    )
      continue;
    const value = flow === "expense" ? -amount : amount;
    // 同名帳戶仍分開計算，輸出只含顯示名稱與末四碼。
    const key = JSON.stringify(
      groupBy.map((field) =>
        field === "account" ? item.accountId : groupValue(item, field),
      ),
    );
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = {
        group: Object.fromEntries(
          groupBy.map((field) => [field, groupValue(item, field)]),
        ),
        sum: 0,
        count: 0,
        min: value,
        max: value,
      };
      groups.set(key, bucket);
    }
    bucket.sum += value;
    bucket.count++;
    bucket.min = Math.min(bucket.min, value);
    bucket.max = Math.max(bucket.max, value);
  }
  const sorted = [...groups.values()]
    .map((bucket) => ({ ...bucket, average: bucket.sum / bucket.count }))
    .sort((a, b) =>
      input.direction === "asc"
        ? a[orderBy] - b[orderBy]
        : b[orderBy] - a[orderBy],
    );
  return {
    currency: "TWD",
    flow,
    cashFlowInclusion,
    missingExchangeRateCurrencies: [...missing].sort(),
    totalGroups: groups.size,
    truncated: groups.size > limit,
    groups: sorted.slice(0, limit).map((row) => ({
      group: row.group,
      ...Object.fromEntries(
        metrics.map((name) => [name, Math.round(row[name])]),
      ),
    })),
  };
}
