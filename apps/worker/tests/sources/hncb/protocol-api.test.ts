import { describe, expect, it } from "vitest";
import {
  hncbConfigSchema,
  hncbIdentityReset,
  parseHncbApiData,
} from "../../../src/sources/hncb/protocol";

// 合成 App API fixture（金額與編號皆為假資料）。
const now = new Date("2026-11-02T15:00:00Z");

describe("華南 App API config schema", () => {
  it("舊 browser 欄位被剔除，只保留 App API 裝置欄位", () => {
    const config = hncbConfigSchema.parse({
      userId: "synthetic-id",
      account: "synthetic-account",
      sessionCookies: "legacy",
      loginMode: "browser",
      browserSessionId: "legacy-session",
      deviceCode: "00000000-0000-4000-8000-000000000001",
      randomNumber: "00000000-0000-4000-8000-000000000002",
      pendingSession: "pending",
      pendingSessionExpiresAt: "2026-11-02T15:05:00Z",
    });
    expect(config).not.toHaveProperty("loginMode");
    expect(config).not.toHaveProperty("sessionCookies");
    expect(config).not.toHaveProperty("browserSessionId");
    expect(config.deviceCode).toBe("00000000-0000-4000-8000-000000000001");
    expect(hncbIdentityReset).toEqual({
      fields: ["userId", "account"],
      reset: [
        "deviceCode",
        "randomNumber",
        "pendingSession",
        "pendingSessionExpiresAt",
      ],
    });
  });
});

describe("華南 App API 存款解析", () => {
  it("臺幣活存與定存彙總列 sourceId 不撞號，金額格式化字串可解析", () => {
    const data = parseHncbApiData(
      {
        depositHome: {
          accountDataList: [
            {
              accountNo: "123456789012",
              accountType: "活期儲蓄存款",
              nickName: "薪轉",
              balance: "$12,345",
              isTimeDeposit: false,
            },
            {
              accountNo: "123456789012",
              accountType: "定期存款",
              balance: "100,000",
              isTimeDeposit: true,
              timeDepositCount: 2,
            },
            {
              accountType: "定期存款",
              balance: "(5,000)",
              isTimeDeposit: true,
              timeDepositCount: 1,
            },
          ],
        },
      },
      now,
    );

    expect(data.bankAccounts.map((account) => account.sourceId)).toEqual([
      "bank:hncb:123456789012:TWD",
      "bank:hncb:123456789012:TWD:time-deposit",
      "bank:hncb:time-deposit:TWD",
    ]);
    expect(data.bankAccounts.map((account) => account.accountType)).toEqual([
      "savings",
      "time_deposit",
      "time_deposit",
    ]);
    expect(data.bankAccounts[0]?.accountName).toBe("薪轉 末四碼 9012");
    expect(
      data.bankBalanceSnapshots.map((snapshot) => snapshot.balance),
    ).toEqual([12345, 100000, -5000]);
    // raw 只留末四碼，不放完整帳號。
    expect(JSON.stringify(data.bankAccounts.map((a) => a.raw))).not.toContain(
      "123456789012",
    );
  });

  it("外幣依 currencyId／currencyName 對照幣別，無法辨識的列略過", () => {
    const data = parseHncbApiData(
      {
        foreignDepositHome: {
          accountDatas: [
            {
              accountNo: "987654321098",
              accountType: "外幣活期存款",
              currencyId: "USD",
              balance: "1,234.56",
            },
            {
              accountNo: "987654321099",
              accountType: "外幣活期存款",
              currencyName: "日圓",
              balance: "50,000",
            },
            {
              accountNo: "987654321100",
              accountType: "外幣活期存款",
              currency: "未知幣別",
              balance: "10",
            },
          ],
        },
      },
      now,
    );

    expect(data.bankAccounts.map((account) => account.sourceId)).toEqual([
      "bank:hncb:987654321098:USD",
      "bank:hncb:987654321099:JPY",
    ]);
    expect(data.bankBalanceSnapshots[0]).toMatchObject({
      balance: 1234.56,
      currency: "USD",
    });
  });
});

describe("華南 App API 信用卡解析", () => {
  const cardHome = {
    creditCards: [{ cardNo: "**** **** **** 4242", cardName: "測試卡" }],
    hasCreditCard: true,
  };

  it("帳單應繳扣除已繳、加未出帳淨額為負債，方向與日期正確", () => {
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 10,
            billData: {
              paymentAmount: "$1,300",
              minPaymentAmount: "1,000",
              paidAmount: "300",
              closeDate: "20261023",
              dueDate: "11/12",
              creditLimit: "100,000",
              details: [
                {
                  txDateMM: "10",
                  txDateDD: "05",
                  valueDate: "10/07",
                  txMemo: "測試商店",
                  txAmount: "1,500",
                  cardNoMask: "****4242",
                },
                {
                  txDateMM: "10",
                  txDateDD: "06",
                  valueDate: "2026/10/08",
                  txMemo: "測試商店退款",
                  txAmount: "-200",
                  cardNoMask: "****4242",
                },
              ],
            },
          },
        ],
        unbilled: {
          pendingbillData: {
            totalAmount: "400",
            noBill: false,
            limitFlag: false,
            moreDataFlag: false,
            details: [
              {
                txDateMM: "10",
                txDateDD: "25",
                txMemo: "未出帳商店",
                txAmount: "400",
                cardNoMask: "****4242",
              },
            ],
          },
        },
      },
      now,
    );

    expect(data.creditCardBills).toEqual([
      expect.objectContaining({
        accountId: "credit:hncb:main",
        sourceId: "hncb:card:bill:2026-10",
        billingPeriod: "2026-10",
        statementAmount: 1300,
        minimumPayment: 1000,
        paidAmount: 300,
        isPaid: false,
        statementClosingDate: "2026-10-23",
        paymentDueDate: "2026-11-12",
      }),
    ]);
    expect(data.bankAccounts).toContainEqual(
      expect.objectContaining({
        sourceId: "credit:hncb:main",
        accountType: "credit",
        creditLimit: 100000,
      }),
    );
    // 剩餘應繳 1300-300=1000，未出帳 400，負債快照 -1400。
    expect(data.bankBalanceSnapshots).toContainEqual(
      expect.objectContaining({
        accountId: "credit:hncb:main",
        sourceId: "snapshot:hncb:credit:main",
        balance: -1400,
        statementBalance: 1300,
        noPaymentNeeded: false,
      }),
    );
    expect(
      data.bankTransactions.map((tx) => [
        tx.amount,
        tx.authorizedAt,
        tx.postedDate,
      ]),
    ).toEqual([
      [-1500, "2026-10-05", "2026-10-07"],
      [200, "2026-10-06", "2026-10-08"],
      [-400, "2026-10-25", undefined],
    ]);
    expect(data.cardUnbilledComplete).toBe(true);
  });

  it("已全額繳清且未出帳 noBill 時無須繳款且未出帳完整", () => {
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: "2026",
            billMonth: "10",
            paymentAmount: "500",
            paidAmount: "500",
            details: [],
          },
        ],
        unbilled: { noBill: true, details: [] },
      },
      now,
    );

    expect(data.creditCardBills[0]?.isPaid).toBe(true);
    expect(data.bankBalanceSnapshots).toContainEqual(
      expect.objectContaining({ balance: 0, noPaymentNeeded: true }),
    );
    expect(data.cardUnbilledComplete).toBe(true);
  });

  it("缺少 paymentAmount 時以明細淨額推算應繳", () => {
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 10,
            details: [
              {
                txDateMM: "10",
                txDateDD: "01",
                txMemo: "繳款",
                txAmount: "-300",
                cardNoMask: "****4242",
              },
              {
                txDateMM: "10",
                txDateDD: "05",
                txMemo: "商店",
                txAmount: "800",
                cardNoMask: "****4242",
              },
            ],
          },
        ],
      },
      now,
    );
    expect(data.creditCardBills[0]?.statementAmount).toBe(500);
    expect(data.cardUnbilledComplete).toBe(false);
  });

  it("應繳為「-」視為無須繳款，未出帳只有退款時仍產生 0 元快照", () => {
    const refund = (day: string, memo: string, amount: string) => ({
      txDateMM: "10",
      txDateDD: day,
      txMemo: memo,
      txAmount: amount,
      cardNoMask: "****4242",
    });
    const zero = { balance: 0, noPaymentNeeded: true };
    const billed = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 10,
            paymentAmount: "-",
            details: [refund("07", "您上期繳款已入帳", "-231")],
          },
        ],
      },
      now,
    );
    expect(billed.creditCardBills[0]?.statementAmount).toBe(0);
    expect(billed.bankBalanceSnapshots).toEqual([
      expect.objectContaining({ ...zero, statementBalance: 0 }),
    ]);
    const unbilled = parseHncbApiData(
      {
        cardHome,
        unbilled: { details: [refund("20", "測試商店退款", "-300")] },
      },
      now,
    );
    expect(unbilled.bankTransactions.map((tx) => tx.amount)).toEqual([300]);
    expect(unbilled.bankBalanceSnapshots).toEqual([
      expect.objectContaining(zero),
    ]);
  });

  it("同日同額同卡多筆消費序號遞增，退款以 :credit 區分且不被 dedupe 刪掉", () => {
    const detail = (memo: string, amount: string) => ({
      txDateMM: "10",
      txDateDD: "05",
      txMemo: memo,
      txAmount: amount,
      cardNoMask: "****4242",
    });
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 10,
            paymentAmount: "500",
            details: [
              detail("商店甲", "500"),
              detail("商店乙", "500"),
              detail("商店退款", "-500"),
            ],
          },
        ],
      },
      now,
    );

    expect(data.bankTransactions.map((tx) => tx.sourceId)).toEqual([
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0",
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:1",
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0:credit",
    ]);
  });

  it("消費與退款分屬帳單／未出帳清單時 ID 仍區分，不互相覆蓋", () => {
    const detail = (memo: string, amount: string) => ({
      txDateMM: "10",
      txDateDD: "05",
      txMemo: memo,
      txAmount: amount,
      cardNoMask: "****4242",
    });
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 10,
            paymentAmount: "500",
            details: [detail("商店甲", "500")],
          },
        ],
        unbilled: { details: [detail("商店退款", "-500")] },
      },
      now,
    );
    expect(data.bankTransactions.map((tx) => tx.sourceId).sort()).toEqual([
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0",
      "hncb:card:tx:v3:4242:2026-10-05:500:unbilled:0:credit",
    ]);
    expect(data.bankTransactions).toHaveLength(2);
  });

  it("同卡同日同額兩筆消費分屬帳單／未出帳時都保留", () => {
    const detail = (memo: string) => ({
      txDateMM: "10",
      txDateDD: "05",
      txMemo: memo,
      txAmount: "500",
      cardNoMask: "****4242",
    });
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 10,
            paymentAmount: "500",
            details: [detail("商店甲")],
          },
        ],
        unbilled: { details: [detail("商店乙")] },
      },
      now,
    );
    expect(data.bankTransactions).toHaveLength(2);
    expect(data.bankTransactions.map((tx) => tx.sourceId).sort()).toEqual([
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0",
      "hncb:card:tx:v3:4242:2026-10-05:500:unbilled:0",
    ]);
    expect(data.bankTransactions.reduce((sum, tx) => sum + tx.amount, 0)).toBe(
      -1000,
    );
  });

  it("同卡同日同額兩筆消費分屬兩期帳單時都保留", () => {
    const detail = (memo: string) => ({
      txDateMM: "10",
      txDateDD: "05",
      txMemo: memo,
      txAmount: "500",
      cardNoMask: "****4242",
    });
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2026,
            billMonth: 11,
            paymentAmount: "500",
            details: [detail("商店乙")],
          },
          {
            billYear: 2026,
            billMonth: 10,
            paymentAmount: "500",
            details: [detail("商店甲")],
          },
        ],
      },
      now,
    );
    expect(data.bankTransactions).toHaveLength(2);
    expect(data.bankTransactions.map((tx) => tx.sourceId).sort()).toEqual([
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-10:0",
      "hncb:card:tx:v3:4242:2026-10-05:500:bill:2026-11:0",
    ]);
  });

  it("商店名稱連續空白（含全形）縮成一格，比照舊 HTML parser", () => {
    const data = parseHncbApiData(
      {
        cardHome,
        unbilled: {
          details: [
            {
              txDateMM: "10",
              txDateDD: "25",
              txMemo: "  商店　 甲\t\t分店  ",
              txAmount: "400",
              cardNoMask: "****4242",
            },
          ],
        },
      },
      now,
    );
    expect(data.bankTransactions[0]?.description).toBe("商店 甲 分店");
  });

  it("12 月消費在 1 月帳單推回前一年，1 月繳款截止推次年", () => {
    const data = parseHncbApiData(
      {
        cardHome,
        bills: [
          {
            billYear: 2027,
            billMonth: 1,
            paymentAmount: "800",
            closeDate: "01/05",
            dueDate: "01/25",
            details: [
              {
                txDateMM: "12",
                txDateDD: "20",
                valueDate: "12/22",
                txMemo: "跨年商店",
                txAmount: "800",
                cardNoMask: "****4242",
              },
            ],
          },
        ],
      },
      new Date("2027-01-10T00:00:00Z"),
    );

    expect(data.bankTransactions[0]).toMatchObject({
      authorizedAt: "2026-12-20",
      postedDate: "2026-12-22",
      sourceId: "hncb:card:tx:v3:4242:2026-12-20:800:bill:2027-01:0",
    });
    expect(data.creditCardBills[0]).toMatchObject({
      statementClosingDate: "2027-01-05",
      paymentDueDate: "2027-01-25",
    });
  });

  it.each([
    // 皆為台灣時間 1 日 07:00，UTC 仍在前一個月。
    ["2027-01-31T23:00:00Z", "02", "2027-02-01"],
    ["2026-12-31T23:00:00Z", "01", "2027-01-01"],
  ])("未出帳以台灣月份推年份，不受帳單年月影響（%s）", (at, month, date) => {
    const data = parseHncbApiData(
      {
        cardHome,
        unbilled: {
          billYear: 2026,
          billMonth: 12,
          details: [
            {
              txDateMM: month,
              txDateDD: "01",
              txMemo: "月初商店",
              txAmount: "100",
              cardNoMask: "****4242",
            },
          ],
        },
      },
      new Date(at),
    );
    expect(data.bankTransactions[0]?.authorizedAt).toBe(date);
  });

  it("當期無帳單時不拿上一期帳單當應繳，摘要仍有欠款時以摘要為準", () => {
    const parse = (summary: Record<string, unknown>) =>
      parseHncbApiData(
        {
          cardHome: { ...cardHome, ...summary },
          unbilled: { noBill: true },
          bills: [
            { billData: { billYear: 2026, billMonth: 10, noBill: true } },
            {
              billData: {
                billYear: 2026,
                billMonth: 9,
                paymentAmount: "5,000",
                details: [],
              },
            },
          ],
        },
        now,
      );
    const settled = parse({});
    expect(settled.bankBalanceSnapshots).toEqual([
      expect.objectContaining({ balance: 0, noPaymentNeeded: true }),
    ]);
    expect(settled.creditCardBills.map((bill) => bill.billingPeriod)).toEqual([
      "2026-09",
    ]);
    expect(
      parse({ paymentAmount: "800", paidAmount: "300" }).bankBalanceSnapshots,
    ).toEqual([
      expect.objectContaining({ balance: -500, noPaymentNeeded: false }),
    ]);
  });

  it("未出帳被截斷時不完整，負債以 totalAmount 估計", () => {
    const data = parseHncbApiData(
      {
        cardHome,
        unbilled: {
          totalAmount: "9,999",
          limitFlag: true,
          details: [
            {
              txDateMM: "10",
              txDateDD: "25",
              txMemo: "未出帳商店",
              txAmount: "400",
              cardNoMask: "****4242",
            },
          ],
        },
      },
      now,
    );

    expect(data.cardUnbilledComplete).toBe(false);
    expect(data.bankBalanceSnapshots).toContainEqual(
      expect.objectContaining({ balance: -9999 }),
    );
  });
});

describe("華南 App API 貸款解析", () => {
  it("貸款帳戶用 loan:hncb:<hash>、快照負債為負數，raw 只留末四碼", () => {
    const data = parseHncbApiData(
      {
        loanHome: {
          detailList: [
            {
              loanAccount: "555566667777",
              creditTypeName: "房屋貸款",
              balance: "$1,000,000",
              amount: "2,000,000",
              interestRate: "2.5%",
              nextPayDate: "2026/11/15",
              amountPayment: "10,000",
              paidInstallment: 12,
              totalInstallment: 240,
            },
          ],
        },
      },
      now,
    );

    const account = data.bankAccounts[0];
    expect(account?.sourceId).toMatch(/^loan:hncb:[0-9a-f]{16}$/);
    expect(account).toMatchObject({
      accountType: "loan",
      loanCategory: "housing",
      loanInterestRate: 2.5,
      accountName: "房屋貸款 末四碼 7777",
    });
    expect(JSON.stringify(account?.raw)).not.toContain("555566667777");
    expect(data.bankBalanceSnapshots[0]).toMatchObject({
      accountId: account?.sourceId,
      balance: -1000000,
      loanPaymentAmount: 10000,
      paymentDueDate: "2026-11-15",
      loanInstallmentsPaid: 12,
      loanInstallmentsTotal: 240,
    });
  });
});
