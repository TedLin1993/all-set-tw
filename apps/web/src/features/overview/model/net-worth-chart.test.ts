import { describe, expect, it } from "vitest";
import {
  buildNetWorthChartData,
  filterNetWorthTimeframe,
  findNetWorthPointAt,
  getNetWorthComparison,
  getStockUnrealizedPnl,
  restoreIncludedNetWorthAssets,
  startsAtTimeframeCutoff,
} from "./net-worth-chart";

describe("淨資產走勢的加密貨幣系列", () => {
  it("Binance 與 MAX 各自沿用最新值後加總，並計入淨資產", () => {
    const rows = [
      {
        date: "2026-10-21",
        netWorth: 1000,
        assetType: "deposit",
        source: "bank",
      },
      {
        date: "2026-10-21",
        netWorth: 300,
        assetType: "crypto",
        source: "binance",
      },
      { date: "2026-10-22", netWorth: 200, assetType: "crypto", source: "max" },
      {
        date: "2026-10-23",
        netWorth: 500,
        assetType: "crypto",
        source: "binance",
      },
    ];
    const points = buildNetWorthChartData(rows, ["crypto", "deposit"]);
    const visible = filterNetWorthTimeframe(
      points,
      "1M",
      new Date(2026, 10, 22),
    );
    expect(visible.map((point) => point.selectedTotal)).toEqual([1500, 1700]);
    expect(startsAtTimeframeCutoff(visible, "1M", new Date(2026, 10, 22))).toBe(
      true,
    );
    // 11/20 的起點是 10/20，首筆 10/21 晚一天就不算完整的一個月。
    expect(startsAtTimeframeCutoff(points, "1M", new Date(2026, 10, 20))).toBe(
      false,
    );
    expect(getNetWorthComparison(visible, visible[0])).toEqual({
      previousDate: "2026-10-22",
      currentDate: "2026-10-23",
      changeValue: 200,
      changePercent: (200 / 1500) * 100,
    });
    // 10/22：binance 沿用 300 + max 200 = 500；10/23：binance 500 + max 沿用 200 = 700
    expect(
      points.map(({ date, crypto, selectedTotal }) => ({
        date,
        crypto,
        selectedTotal,
      })),
    ).toEqual([
      { date: "2026-10-21", crypto: 300, selectedTotal: 1300 },
      { date: "2026-10-22", crypto: 500, selectedTotal: 1500 },
      { date: "2026-10-23", crypto: 700, selectedTotal: 1700 },
    ]);
  });

  it("投入成本是階梯序列：依圖上日期沿用前值，不另外增加日期", () => {
    const rows = [
      {
        date: "1900-01-01",
        netWorth: 800,
        assetType: "stock_cost",
        source: "cost",
      },
      {
        date: "2026-10-21",
        netWorth: 1000,
        assetType: "stock",
        source: "tw-stock",
      },
      {
        date: "2026-10-22",
        netWorth: 900,
        assetType: "stock_cost",
        source: "cost",
      },
      {
        date: "2026-10-23",
        netWorth: 1200,
        assetType: "stock",
        source: "tw-stock",
      },
    ];
    const points = buildNetWorthChartData(rows, ["stock"]);
    expect(
      points.map(({ date, stock, stockCost }) => ({ date, stock, stockCost })),
    ).toEqual([
      { date: "2026-10-21", stock: 1000, stockCost: 800 },
      { date: "2026-10-23", stock: 1200, stockCost: 900 },
    ]);
  });

  it("美股市值還沒進入走勢時，未實現損益扣掉成本中的美股，台股損益照常計算", () => {
    const cost = (date: string, netWorth: number, assetType: string) => ({
      date,
      netWorth,
      assetType,
      source: "cost",
    });
    const rows = [
      // 成本線已含美股買進 300，但市值只有台股。
      cost("2026-10-20", 1300, "stock_cost"),
      cost("2026-10-20", 300, "stock_cost_unvalued"),
      {
        date: "2026-10-21",
        netWorth: 1100,
        assetType: "stock",
        source: "tdcc",
      },
      // 美股市值進入走勢：尚無市值的成本歸零。
      cost("2026-10-22", 1350, "stock_cost"),
      cost("2026-10-22", 0, "stock_cost_unvalued"),
      {
        date: "2026-10-22",
        netWorth: 400,
        assetType: "stock",
        source: "sinotrade",
      },
    ];
    const points = buildNetWorthChartData(rows, ["stock"]);
    expect(
      points.map((point) => ({
        date: point.date,
        stockCost: point.stockCost,
        pnl: getStockUnrealizedPnl(point),
      })),
    ).toEqual([
      {
        date: "2026-10-21",
        stockCost: 1300,
        // 1,100 −（1,300 − 300）：只算台股。
        pnl: { pnl: 100, percent: 10, excludesUnvalued: true },
      },
      {
        date: "2026-10-22",
        stockCost: 1350,
        // 台股 1,100 沿用前值 + 美股 400 − 1,350。
        pnl: { pnl: 150, percent: (150 / 1350) * 100, excludesUnvalued: false },
      },
    ]);
  });

  it("舊版偏好自動補上新的預設類別，看過後取消的類別維持取消", () => {
    expect(restoreIncludedNetWorthAssets(["stock", "deposit"], null)).toEqual([
      "stock",
      "deposit",
      "crypto",
    ]);
    expect(
      restoreIncludedNetWorthAssets(
        ["stock", "deposit"],
        ["stock", "fund", "crypto", "deposit", "manual"],
      ),
    ).toEqual(["stock", "deposit"]);
    expect(restoreIncludedNetWorthAssets(["bogus"], null)).toBeNull();
    expect(restoreIncludedNetWorthAssets("x", null)).toBeNull();
  });
});

it("比較選取日期與最新紀錄，選取最新時改比較區間起點", () => {
  const points = [
    { date: "2026-02-27", selectedTotal: 100 },
    { date: "2026-03-15", selectedTotal: 130 },
    { date: "2026-03-31", selectedTotal: 160 },
  ];
  expect(getNetWorthComparison(points, points[1])).toEqual({
    previousDate: "2026-03-15",
    currentDate: "2026-03-31",
    changeValue: 30,
    changePercent: (30 / 130) * 100,
  });
  expect(getNetWorthComparison(points, points[2])).toEqual({
    previousDate: "2026-02-27",
    currentDate: "2026-03-31",
    changeValue: 60,
    changePercent: 60,
  });
  expect(
    getNetWorthComparison(
      [
        { date: "2026-03-01", selectedTotal: 0 },
        { date: "2026-03-31", selectedTotal: 50 },
      ],
      undefined,
    ),
  ).toEqual({
    previousDate: "2026-03-01",
    currentDate: "2026-03-31",
    changeValue: 50,
    changePercent: null,
  });
  expect(getNetWorthComparison([points[0]], points[0])).toBeNull();
});

it("選取沒有紀錄的日期時使用之前最近一筆，早於所有紀錄時使用首筆", () => {
  const points = [
    { date: "2026-02-27", selectedTotal: 100 },
    { date: "2026-03-15", selectedTotal: 130 },
    { date: "2026-03-31", selectedTotal: 160 },
  ];
  expect(findNetWorthPointAt(points, "2026-03-15")).toBe(points[1]);
  expect(findNetWorthPointAt(points, "2026-03-30")).toBe(points[1]);
  expect(findNetWorthPointAt(points, "2026-01-01")).toBe(points[0]);
  expect(findNetWorthPointAt([], "2026-03-15")).toBeUndefined();
});
