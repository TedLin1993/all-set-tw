import type { NetWorthHistoryRow } from "@/data/assets/types";

export type NetWorthAssetType =
  "stock" | "fund" | "crypto" | "deposit" | "manual";
export type NetWorthDisplayMode = "sum" | "breakdown";
export type NetWorthTimeframe = "1M" | "3M" | "6M" | "1Y" | "ALL";
export type NetWorthComparisonPeriod = "day" | "week" | "month";

export const NET_WORTH_COMPARISON_PERIODS: Array<{
  key: NetWorthComparisonPeriod;
  label: string;
  days?: number;
}> = [
  { key: "day", label: "較昨日", days: 1 },
  { key: "week", label: "較上週", days: 7 },
  { key: "month", label: "較上月" },
];

export interface NetWorthChartPoint {
  date: string;
  stock?: number;
  fund?: number;
  crypto?: number;
  deposit?: number;
  manual?: number;
  /** 股票投入成本（台幣）；後端無法與市值對應時沒有資料。 */
  stockCost?: number;
  /** 投入成本中，美股市值還沒進入走勢的部分（台幣）；算未實現損益時扣除。 */
  stockCostUnvalued?: number;
  selectedTotal: number;
}

export interface NetWorthComparison {
  currentDate: string;
  currentValue: number;
  targetDate: string;
  previousDate: string;
  previousValue: number;
  changeValue: number;
  changePercent: number | null;
}

export const NET_WORTH_ASSET_SERIES: Array<{
  key: NetWorthAssetType;
  label: string;
  color: string;
}> = [
  { key: "stock", label: "股票/ETF", color: "var(--chart-stock, #6574cd)" },
  { key: "fund", label: "基金", color: "var(--chart-fund, #9b6bb0)" },
  { key: "crypto", label: "加密貨幣", color: "var(--chart-crypto, #c0703a)" },
  { key: "deposit", label: "存款", color: "var(--color-steel)" },
  { key: "manual", label: "其他資產", color: "var(--chart-manual, #b5853f)" },
];

export const NET_WORTH_DEFAULT_ASSETS: NetWorthAssetType[] = [
  "stock",
  "fund",
  "crypto",
  "deposit",
];

/** 加入「已知資產類別」紀錄前，偏好清單可選的類別。 */
const LEGACY_KNOWN_ASSETS: NetWorthAssetType[] = [
  "stock",
  "fund",
  "deposit",
  "manual",
];

function isNetWorthAssetType(value: unknown): value is NetWorthAssetType {
  return NET_WORTH_ASSET_SERIES.some(({ key }) => key === value);
}

/**
 * 還原使用者儲存的圖表類別。儲存當時還不存在、且預設納入的新類別（例如加密貨幣）
 * 自動加入，避免舊偏好讓走勢圖的淨資產默默少算；使用者看過後取消的類別維持取消。
 * 回傳 null 表示沒有有效偏好，沿用預設。
 */
export function restoreIncludedNetWorthAssets(
  saved: unknown,
  known: unknown,
): NetWorthAssetType[] | null {
  if (!Array.isArray(saved)) return null;
  const included = saved.filter(isNetWorthAssetType);
  if (included.length === 0) return null;
  const knownAssets = Array.isArray(known)
    ? known.filter(isNetWorthAssetType)
    : LEGACY_KNOWN_ASSETS;
  const added = NET_WORTH_DEFAULT_ASSETS.filter(
    (key) => !knownAssets.includes(key) && !included.includes(key),
  );
  return [...included, ...added];
}

const TIMEFRAME_MONTHS: Record<NetWorthTimeframe, number | null> = {
  "1M": 1,
  "3M": 3,
  "6M": 6,
  "1Y": 12,
  ALL: null,
};

function matchesAssetType(row: NetWorthHistoryRow, type: NetWorthAssetType) {
  if (type === "manual") return row.source === "manual";
  if (type === "deposit")
    return row.source === "bank" && row.assetType === "deposit";
  return row.assetType === type;
}

function cutoffDate(timeframe: NetWorthTimeframe, now: Date) {
  const months = TIMEFRAME_MONTHS[timeframe];
  if (months === null) return null;
  const targetMonth = new Date(now.getFullYear(), now.getMonth() - months, 1);
  const lastDay = new Date(
    targetMonth.getFullYear(),
    targetMonth.getMonth() + 1,
    0,
  ).getDate();
  const cutoff = new Date(
    targetMonth.getFullYear(),
    targetMonth.getMonth(),
    Math.min(now.getDate(), lastDay),
  );
  const year = cutoff.getFullYear();
  const month = String(cutoff.getMonth() + 1).padStart(2, "0");
  const day = String(cutoff.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function filterNetWorthTimeframe(
  points: NetWorthChartPoint[],
  timeframe: NetWorthTimeframe,
  now = new Date(),
) {
  const cutoff = cutoffDate(timeframe, now);
  return cutoff === null
    ? points
    : points.filter((point) => point.date >= cutoff);
}

// 資料與查詢日期皆為升冪，每個來源只往前讀，同日沿用最後一筆。
function createValueReader(rows: NetWorthHistoryRow[]) {
  let index = 0;
  return (date: string) => {
    while (index < rows.length && rows[index].date <= date) index++;
    return rows[index - 1]?.netWorth;
  };
}

/** 後端 `STOCK_COST_UNVALUED_ASSET_TYPE`：投入成本中，美股市值還沒進入走勢的部分。 */
const STOCK_COST_UNVALUED_ASSET_TYPE = "stock_cost_unvalued";

/**
 * 股票未實現損益：市值減投入成本。成本中美股市值還沒進入走勢的部分先扣除，只比較市值涵蓋的持股，
 * 此時 `excludesUnvalued` 為 true（損益不含美股）。沒有成本時回傳 null。
 */
export function getStockUnrealizedPnl(point: NetWorthChartPoint) {
  if (point.stockCost === undefined) return null;
  const unvalued = point.stockCostUnvalued ?? 0;
  const cost = point.stockCost - unvalued;
  const pnl = point.selectedTotal - cost;
  return {
    pnl,
    percent: cost > 0 ? (pnl / cost) * 100 : null,
    excludesUnvalued: unvalued > 0,
  };
}

function subtractDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - days);
  return value.toISOString().slice(0, 10);
}

function subtractCalendarMonth(date: string) {
  const value = new Date(`${date}T00:00:00Z`);
  const originalDay = value.getUTCDate();
  value.setUTCDate(1);
  value.setUTCMonth(value.getUTCMonth() - 1);
  const lastDay = new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0),
  ).getUTCDate();
  value.setUTCDate(Math.min(originalDay, lastDay));
  return value.toISOString().slice(0, 10);
}

/** 以選取日為準，在依日期升冪排列的完整走勢中往前找最近的有效快照。 */
export function getNetWorthComparison(
  points: NetWorthChartPoint[],
  period: NetWorthComparisonPeriod,
  current: NetWorthChartPoint | undefined,
): NetWorthComparison | null {
  const option = NET_WORTH_COMPARISON_PERIODS.find(
    (option) => option.key === period,
  );
  if (!option || !current) return null;
  const targetDate =
    option.days === undefined
      ? subtractCalendarMonth(current.date)
      : subtractDays(current.date, option.days);
  let previous: NetWorthChartPoint | undefined;
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].date <= targetDate) {
      previous = points[i];
      break;
    }
  }
  if (!previous) return null;
  const changeValue = current.selectedTotal - previous.selectedTotal;
  return {
    currentDate: current.date,
    currentValue: current.selectedTotal,
    targetDate,
    previousDate: previous.date,
    previousValue: previous.selectedTotal,
    changeValue,
    changePercent:
      previous.selectedTotal === 0
        ? null
        : (changeValue / Math.abs(previous.selectedTotal)) * 100,
  };
}

function buildAssetSeries(
  rows: NetWorthHistoryRow[],
  type: NetWorthAssetType,
  dates: string[],
) {
  const matchingRows = rows.filter((row) => matchesAssetType(row, type));
  const identities = new Map<string, NetWorthHistoryRow[]>();

  for (const row of matchingRows) {
    const identity = `${row.source}:${row.assetType}`;
    const values = identities.get(identity) ?? [];
    values.push(row);
    identities.set(identity, values);
  }

  const readers = Array.from(identities.values(), createValueReader);

  return new Map(
    dates.map((date) => [
      date,
      readers.reduce<number | undefined>((sum, read) => {
        const value = read(date);
        return value === undefined ? sum : (sum ?? 0) + value;
      }, undefined),
    ]),
  );
}

export function getAvailableNetWorthAssets(rows: NetWorthHistoryRow[]) {
  return new Set(
    NET_WORTH_ASSET_SERIES.filter(({ key }) =>
      rows.some((row) => matchesAssetType(row, key)),
    ).map(({ key }) => key),
  );
}

export function buildNetWorthChartData(
  rows: NetWorthHistoryRow[],
  includedAssets: NetWorthAssetType[],
): NetWorthChartPoint[] {
  const sortedRows = rows.slice().sort((a, b) => a.date.localeCompare(b.date));
  const included = new Set(includedAssets);
  const dates = [
    ...new Set(
      sortedRows
        .filter((row) =>
          NET_WORTH_ASSET_SERIES.some(
            ({ key }) => included.has(key) && matchesAssetType(row, key),
          ),
        )
        .map((row) => row.date),
    ),
  ];

  const valuesByType = Object.fromEntries(
    NET_WORTH_ASSET_SERIES.map(({ key }) => [
      key,
      buildAssetSeries(sortedRows, key, dates),
    ]),
  ) as Record<NetWorthAssetType, Map<string, number | undefined>>;

  // 成本是階梯序列（成交日一點），依圖上的日期沿用前值；不為成本另外增加日期。
  const costRows = sortedRows.filter((row) => row.assetType === "stock_cost");

  const unvaluedRows = sortedRows.filter(
    (row) => row.assetType === STOCK_COST_UNVALUED_ASSET_TYPE,
  );

  const readCost = createValueReader(costRows);
  const readUnvalued = createValueReader(unvaluedRows);
  return dates.map((date) => {
    const point: NetWorthChartPoint = {
      date,
      stock: valuesByType.stock.get(date),
      fund: valuesByType.fund.get(date),
      crypto: valuesByType.crypto.get(date),
      deposit: valuesByType.deposit.get(date),
      manual: valuesByType.manual.get(date),
      stockCost: readCost(date),
      stockCostUnvalued: readUnvalued(date),
      selectedTotal: 0,
    };
    point.selectedTotal = includedAssets.reduce(
      (sum, key) => sum + (point[key] ?? 0),
      0,
    );
    return point;
  });
}
