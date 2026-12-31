import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertFubonTransactionRange } from "../../../src/sources/fubon/connector";
import {
  FUBON_CREDIT_ACCOUNT_ID,
  FubonSyncReport,
  depositTransactions,
  exceedsFubonRangeLimit,
  fubonTransactionRange,
  parseFubonData,
  parseFubonDepositTransactionsPage,
  splitFubonRange,
  type FubonDepositTransactionRow,
  type FubonPayloads,
} from "../../../src/sources/fubon/protocol";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("台北富邦交易明細查詢期間", () => {
  afterEach(() => vi.restoreAllMocks());

  it("近三個月以台灣日期計算（UTC 前一日的台灣凌晨、月底日期夾到該月最後一日）", () => {
    // 2026-10-14T17:00Z = 台灣 2026-10-15 01:00
    expect(fubonTransactionRange(new Date("2026-10-14T17:00:00Z"))).toEqual({
      start: "2026/07/15",
      end: "2026/10/15",
    });
    expect(fubonTransactionRange(new Date("2026-05-31T04:00:00Z"))).toEqual({
      start: "2026/02/28",
      end: "2026/05/31",
    });
  });

  it("回應頁回顯的期間（例如預設的當日）與要求不符時記錄 range_mismatch（只含日期）並失敗", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const todayOnly = fixture("deposit-transactions.html")
      .replace(/(name="form1:startDate"[^>]*value=")[^"]*/, "$12026/10/15")
      .replace(/(name="form1:endDate"[^>]*value=")[^"]*/, "$12026/10/15");
    const parsed = parseFubonDepositTransactionsPage(todayOnly);
    const requested = { start: "2026/07/15", end: "2026/10/15" };
    expect(() =>
      assertFubonTransactionRange(requested, parsed, "convenient90"),
    ).toThrow(/查詢期間/);
    const logged = JSON.parse(String(warn.mock.calls.at(-1)?.[0]));
    expect(logged).toEqual({
      event: "fubon_transaction_range_mismatch",
      connectorId: "fubon",
      requested,
      echoed: { start: "2026/10/15", end: "2026/10/15" },
      mode: "convenient90",
    });
    expect(() =>
      assertFubonTransactionRange(
        requested,
        { startDate: "2026/07/15", endDate: "2026/10/15" },
        "custom",
      ),
    ).not.toThrow();
  });

  it("單次查詢上限六個月：三個月與分段期間不超過，超過六個月才需分割", () => {
    expect(
      exceedsFubonRangeLimit({ start: "2026/07/15", end: "2026/10/15" }),
    ).toBe(false);
    expect(
      exceedsFubonRangeLimit({ start: "2026/04/15", end: "2026/10/15" }),
    ).toBe(false);
    expect(
      exceedsFubonRangeLimit({ start: "2026/04/14", end: "2026/10/15" }),
    ).toBe(true);
    expect(splitFubonRange({ start: "2026/07/15", end: "2026/10/15" })).toEqual(
      [
        { start: "2026/07/15", end: "2026/08/30" },
        { start: "2026/08/31", end: "2026/10/15" },
      ],
    );
  });
});

const ACCOUNT_ID = "fubon:deposit:01234500004321:TWD";
const row = (
  overrides: Partial<FubonDepositTransactionRow>,
): FubonDepositTransactionRow => ({
  bookingDate: "2026-09-01",
  transactedAt: "2026-09-01T10:00:00+08:00",
  summary: "轉帳",
  amount: -100,
  balanceAfter: 900,
  memo: "測試",
  ...overrides,
});

describe("台北富邦交易去重", () => {
  const julyRow = row({ bookingDate: "2026-07-20", balanceAfter: 1000 });
  // 同一日兩筆完全相同的合法交易（例如即時餘額未提供）。
  const twinA = row({ balanceAfter: undefined, transactedAt: undefined });
  const twinB = row({ balanceAfter: undefined, transactedAt: undefined });
  const octRow = row({
    bookingDate: "2026-10-01",
    amount: 500,
    balanceAfter: 1400,
  });

  it("同頁完全相同的合法交易以序號區分，不會被合併", () => {
    const result = depositTransactions(ACCOUNT_ID, "01234500004321", "TWD", [
      [twinA, twinB],
    ]);
    expect(result.duplicatesRemoved).toBe(0);
    expect(
      result.records.map((record) => record.sourceId.split(":").at(-1)),
    ).toEqual(["1", "2"]);
    expect(new Set(result.records.map((record) => record.sourceId)).size).toBe(
      2,
    );
  });

  it("ID 在不同同步、重疊的三個月期間與分段期間之間一致", () => {
    const id = (pages: FubonDepositTransactionRow[][]) =>
      depositTransactions(ACCOUNT_ID, "1234500004321", "TWD", pages)
        .records.map((record) => record.sourceId)
        .sort();
    const fullWindow = id([[julyRow, twinA, twinB, octRow]]);
    // 分段：七／八月一段，九／十月一段（以整日切割）。
    const splitWindows = id([[julyRow], [twinA, twinB, octRow]]);
    // 隔日同步：期間右移，七月那筆已在期間外。
    const nextDay = id([[twinA, twinB, octRow]]);
    expect(splitWindows).toEqual(fullWindow);
    expect(fullWindow).toEqual(expect.arrayContaining(nextDay));
    // 帳號前置補零不同（總覽 14 碼、選單 16 碼）也得到相同 ID。
    expect(
      depositTransactions(ACCOUNT_ID, "001234500004321", "TWD", [[octRow]])
        .records[0].sourceId,
    ).toBe(id([[octRow]])[0]);
    expect(
      fullWindow.every((value) => value.startsWith("fubon:deposit:tx:v2:")),
    ).toBe(true);
  });

  it("附註文字變動（例如截斷）不改變 ID；摘要、金額或餘額不同則為不同交易", () => {
    const base = depositTransactions(ACCOUNT_ID, "1", "TWD", [[octRow]])
      .records[0].sourceId;
    const memoChanged = depositTransactions(ACCOUNT_ID, "1", "TWD", [
      [{ ...octRow, memo: "測" }],
    ]).records[0].sourceId;
    expect(memoChanged).toBe(base);
    for (const changed of [
      { summary: "跨行轉帳" },
      { amount: 501 },
      { balanceAfter: 1401 },
    ]) {
      expect(
        depositTransactions(ACCOUNT_ID, "1", "TWD", [
          [{ ...octRow, ...changed }],
        ]).records[0].sourceId,
      ).not.toBe(base);
    }
  });

  it("同一次同步內重疊的期間只保留一筆並記入 fubon_sync_summary 的 duplicatesRemoved", () => {
    const result = depositTransactions(ACCOUNT_ID, "1", "TWD", [
      [julyRow, twinA, twinB],
      [twinA, twinB, octRow],
    ]);
    expect(result.records).toHaveLength(4);
    expect(result.duplicatesRemoved).toBe(2);

    const page = (rows: string) =>
      fixture("deposit-transactions.html").replace(
        /(<table[^>]*id="form1:resultGrid_DataGridBody"[^>]*>[\s\S]*?<\/tr>)[\s\S]*?(<\/table>)/,
        `$1${rows}$2`,
      );
    const tr = (cells: string[]) =>
      `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
    const a = tr([
      "2026/09/01",
      "2026/09/01 10:00:00",
      "轉帳",
      "100.00",
      "",
      "900.00",
      "",
    ]);
    const b = tr([
      "2026/09/02",
      "2026/09/02 11:00:00",
      "薪資",
      "",
      "1,000.00",
      "1,900.00",
      "",
    ]);
    const report = new FubonSyncReport();
    const data = parseFubonData(
      {
        depositOverviewHtml: fixture("deposit-overview.html"),
        depositTransactions: [
          {
            accountNo: "01234500004321",
            currency: "TWD",
            pages: [page(a + b), page(b)],
          },
        ],
      },
      new Date("2026-10-15T02:00:00Z"),
      report,
    );
    const deposits = data.bankTransactions.filter((tx) =>
      tx.sourceId.startsWith("fubon:deposit:tx:"),
    );
    expect(deposits).toHaveLength(2);
    expect(report.summary().duplicatesRemoved).toEqual({
      twdTransactions: 1,
      cardTransactions: 0,
    });
  });

  it("信用卡未出帳與帳單同卡同日同金額時不撞 ID；未出帳轉入帳單沿用相同 ID", () => {
    const base = {
      depositTransactions: [],
    } satisfies Partial<FubonPayloads>;
    const billHtml = fixture("card-bill.html");
    // 未出帳列改成與帳單中某筆（9876、2026-09-09、1,050）相同的卡、日期與金額。
    const unbilledHtml = fixture("card-unbilled.html")
      .replace(/2026\/09\/30/g, "2026/09/09")
      .replace(/>640</g, ">1,050<");
    const report = new FubonSyncReport();
    const data = parseFubonData(
      {
        ...base,
        card: {
          hasCreditCard: true,
          statusHtml: fixture("card-payment-status.html"),
          billHtmls: [billHtml],
          unbilledHtml,
        },
      },
      new Date("2026-10-15T02:00:00Z"),
      report,
    );
    const matching = data.bankTransactions.filter(
      (tx) =>
        tx.accountId === FUBON_CREDIT_ACCOUNT_ID &&
        tx.sourceId.startsWith("fubon:card:tx:v1:9876:2026-09-09:-1050:"),
    );
    expect(
      matching.map((tx) => [
        tx.sourceId.split(":").at(-1),
        tx.status,
        Boolean((tx.raw as { unbilled?: boolean } | undefined)?.unbilled),
      ]),
    ).toEqual([
      ["1", "posted", false],
      ["2", "posted", true],
    ]);
    expect(report.summary().duplicatesRemoved.cardTransactions).toBe(0);

    // 沒有相同帳單列時，未出帳列為序號 1，入帳後帳單列同樣為序號 1（upsert 同一筆）。
    const unbilledOnly = parseFubonData(
      {
        ...base,
        card: {
          hasCreditCard: true,
          statusHtml: fixture("card-payment-status.html"),
          billHtmls: [billHtml],
          unbilledHtml: fixture("card-unbilled.html"),
        },
      },
      new Date("2026-10-15T02:00:00Z"),
    ).bankTransactions.find(
      (tx) => (tx.raw as { unbilled?: boolean } | undefined)?.unbilled === true,
    );
    expect(unbilledOnly?.sourceId).toBe(
      "fubon:card:tx:v1:9876:2026-09-30:-640:1",
    );
  });
});
