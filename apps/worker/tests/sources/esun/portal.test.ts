import { describe, expect, it } from "vitest";
import {
  buildEsunCreditTimelinePages,
  collectEsunSnapshot,
  readEsunCardBalances,
  type EsunPortalApi,
  type EsunSnapshot,
} from "../../../src/sources/esun/portal";
import {
  buildEsunCreditCardData,
  normalizeEsunTimelineTransactions,
  type EsunTimelinePage,
  type EsunTimelineTransaction,
} from "../../../src/sources/esun/connector";

function page(transactions: EsunTimelineTransaction[]): EsunTimelinePage {
  return {
    timelineList: [
      {
        year: "2026",
        month: "07",
        txnList: transactions,
      },
    ],
  };
}

function transaction(
  acfg: string,
  overrides: Partial<EsunTimelineTransaction> = {},
): EsunTimelineTransaction {
  return {
    payCur: "TWD",
    payAmt: "252",
    storeName: "全支付﹘全聯",
    consumerDt: "07/05",
    cardNo: "****1204",
    acfg,
    ...overrides,
  };
}

describe("E.SUN bill payment status", () => {
  it.each([
    [true, true, 12040],
    [false, false, 27248],
    ["false", undefined, 27248],
    [undefined, undefined, 27248],
  ])(
    "maps creditCardFeePaid %s to %s and excludes paid debt",
    (overviewPaid, isPaid, outstanding) => {
      const snapshot: EsunSnapshot = {
        hasCreditCard: true,
        cardOverview: {
          resultCode: "0000",
          resultBody: {
            creditCardFeePaid: overviewPaid,
            currentStatement: [{ currency: "TWD", totalAmountDue: "15,208" }],
            nextStatement: [{ currency: "TWD", unpostedAmount: "12,040" }],
          },
        },
        billSummary: { body: { billInfo: {} } },
        billPeriod: "202608",
        realtime: {},
        creditHistory: [],
        twDeposits: [],
        frDeposits: [],
      };

      expect(readEsunCardBalances(snapshot)).toMatchObject({
        statementBalance: 15208,
        outstanding,
        isPaid,
      });
    },
  );

  it.each([
    [15208, 0],
    [0, 0],
    [-137, -137],
  ])(
    "preserves credits when a paid statement of %s has no new purchases",
    (statementBalance, outstanding) => {
      const snapshot: EsunSnapshot = {
        hasCreditCard: true,
        cardOverview: {
          resultCode: "0000",
          resultBody: {
            creditCardFeePaid: true,
            currentStatement: [
              { currency: "TWD", totalAmountDue: statementBalance },
            ],
          },
        },
        billSummary: { body: { billInfo: {} } },
        billPeriod: "202608",
        realtime: {},
        creditHistory: [],
        twDeposits: [],
        frDeposits: [],
      };

      expect(readEsunCardBalances(snapshot)).toMatchObject({
        statementBalance,
        outstanding,
        isPaid: true,
      });
    },
  );
});

describe("E.SUN credit card timeline normalization", () => {
  it("collapses pending and posted lifecycle copies into one stable transaction", () => {
    const rows = normalizeEsunTimelineTransactions([
      page([transaction("未入帳"), transaction("已入帳")]),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].sourceId).toBe(
      "2026-07-05T00:00:00.000Z:credit:esun:1204:全支付﹘全聯:252:TWD:1",
    );
    expect(rows[0]).toMatchObject({
      accountId: "credit:esun:main",
      cardLast4: "1204",
      amount: -252,
      status: "posted",
      authorizedAt: "2026-07-05",
      postedDate: "2026-07-05T00:00:00.000Z",
    });
    expect((rows[0].raw as EsunTimelineTransaction).acfg).toBe("已入帳");
  });

  it("treats unbilled history as posted and only realtime purchases as pending", () => {
    const history = (acfg: string) =>
      transaction(acfg, { esunFeed: "history" });
    const realtime = (overrides: Partial<EsunTimelineTransaction> = {}) =>
      transaction("未入帳", {
        esunFeed: "realtime",
        consumerTime: "12:34:56",
        ...overrides,
      });
    const rows = normalizeEsunTimelineTransactions([
      page([
        history("未入帳"),
        realtime(),
        realtime({ storeName: "尚未請款商店", payAmt: "80" }),
      ]),
    ]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      amount: -252,
      status: "posted",
      authorizedAt: "2026-07-05T12:34:56+08:00",
      postedDate: "2026-07-05T00:00:00.000Z",
    });
    expect(rows[1]).toMatchObject({ amount: -80, status: "pending" });
    expect(rows[1].postedDate).toBeUndefined();

    // 結帳後沿用同一識別碼，不會多出一筆。
    const [billed] = normalizeEsunTimelineTransactions([
      page([history("已入帳")]),
    ]);
    expect(billed).toMatchObject({
      sourceId: rows[0].sourceId,
      status: "posted",
      postedDate: rows[0].postedDate,
    });
  });

  it("keeps negative history amounts as refunds instead of purchases", () => {
    const rows = normalizeEsunTimelineTransactions(
      buildEsunCreditTimelinePages({
        realtime: { body: { transList: [] } },
        creditHistory: [
          {
            body: {
              transList: [
                {
                  year: "2026",
                  month: "09",
                  transDetailList: [
                    {
                      merchantName: "優食台灣股份有限公司",
                      cardNo: "4751-XXXX-XXXX-0412",
                      transMonthDay: "0906",
                      paymentAmount: 199,
                      paymentCurrency: "TWD",
                      statusName: "已入帳",
                    },
                    {
                      merchantName: "優食台灣股份有限公司",
                      cardNo: "4751-XXXX-XXXX-0412",
                      transMonthDay: "0906",
                      paymentAmount: -199,
                      paymentCurrency: "TWD",
                      statusName: "已入帳",
                    },
                  ],
                },
              ],
            },
          },
        ],
      }),
    );

    expect(rows.map((row) => row.amount).sort((a, b) => a - b)).toEqual([
      -199, 199,
    ]);
  });

  it("consolidates single-card and multi-card E.SUN snapshots into one shared main account with cardLast4", () => {
    const snapshot: EsunSnapshot = {
      hasCreditCard: true,
      cardOverview: {
        resultCode: "0000",
        resultBody: {
          creditCardFeePaid: false,
          currentStatement: [{ currency: "TWD", totalAmountDue: "3,000" }],
          nextStatement: [{ currency: "TWD", unpostedAmount: "500" }],
        },
      },
      billSummary: { body: { billInfo: {} } },
      billPeriod: "202611",
      realtime: {
        body: {
          cardInfoList: [{ cardNo: "****1204" }, { cardNo: "****9876" }],
          transList: [],
        },
      },
      creditHistory: [
        {
          body: {
            transList: [
              {
                year: "2026",
                month: "11",
                transDetailList: [
                  {
                    merchantName: "超商甲",
                    cardNo: "4751-XXXX-XXXX-1204",
                    transMonthDay: "1105",
                    paymentAmount: 120,
                    paymentCurrency: "TWD",
                    statusName: "已入帳",
                  },
                  {
                    merchantName: "超商甲",
                    cardNo: "5241-XXXX-XXXX-9876",
                    transMonthDay: "1105",
                    paymentAmount: 120,
                    paymentCurrency: "TWD",
                    statusName: "已入帳",
                  },
                ],
              },
            ],
          },
        },
      ],
      twDeposits: [],
      frDeposits: [],
    };

    const result = buildEsunCreditCardData(
      snapshot,
      new Date("2026-11-20T00:00:00.000Z"),
    );

    expect(result.bankAccounts).toEqual([
      {
        sourceId: "credit:esun:main",
        institutionName: "玉山銀行",
        accountName: "玉山信用卡",
        accountType: "credit",
        currency: "TWD",
      },
    ]);
    expect(result.bankBalanceSnapshots).toMatchObject([
      {
        accountId: "credit:esun:main",
        balance: -3500,
        statementBalance: 3000,
        currency: "TWD",
      },
    ]);
    expect(result.creditCardBills).toMatchObject([
      {
        accountId: "credit:esun:main",
        billingPeriod: "2026-11",
        statementAmount: 3000,
        isPaid: false,
      },
    ]);
    expect(result.bankTransactions).toMatchObject([
      {
        accountId: "credit:esun:main",
        cardLast4: "1204",
        sourceId: "2026-11-05T00:00:00.000Z:credit:esun:1204:超商甲:120:TWD:1",
        amount: -120,
      },
      {
        accountId: "credit:esun:main",
        cardLast4: "9876",
        sourceId: "2026-11-05T00:00:00.000Z:credit:esun:9876:超商甲:120:TWD:1",
        amount: -120,
      },
    ]);
  });

  it("omits balance snapshot when both overview and bill total are unavailable, but writes explicit zero balance", () => {
    const unavailableSnapshot: EsunSnapshot = {
      hasCreditCard: true,
      cardOverview: null,
      billSummary: null,
      billPeriod: null,
      realtime: { body: { transList: [] } },
      creditHistory: [],
      twDeposits: [],
      frDeposits: [],
    };
    const unavailable = buildEsunCreditCardData(
      unavailableSnapshot,
      new Date("2026-11-20T00:00:00.000Z"),
    );
    expect(unavailable.bankAccounts).toHaveLength(1);
    expect(unavailable.bankBalanceSnapshots).toEqual([]);

    const zeroSnapshot: EsunSnapshot = {
      ...unavailableSnapshot,
      cardOverview: {
        resultCode: "0000",
        resultBody: {
          creditCardFeePaid: true,
          currentStatement: [{ currency: "TWD", totalAmountDue: 0 }],
          nextStatement: [{ currency: "TWD", unpostedAmount: 0 }],
        },
      },
    };
    const zero = buildEsunCreditCardData(
      zeroSnapshot,
      new Date("2026-11-20T00:00:00.000Z"),
    );
    expect(zero.bankBalanceSnapshots).toMatchObject([
      {
        accountId: "credit:esun:main",
        balance: 0,
        noPaymentNeeded: true,
      },
    ]);
  });
});

// Deposit prequery answers seen on a real card-only account (fields unrelated
// to the decision omitted).
const noTwdAccount = {
  resultCode: "S001",
  resultDescription: "親愛的顧客您好，查無臺幣帳號，或您尚未開立臺幣帳戶。",
  resultBody: null,
  errorMessages: null,
};
const noForeignAccount = {
  resultCode: "S001",
  resultDescription: "親愛的顧客您好，查無外幣帳號，或您尚未開立外幣帳戶。",
  resultBody: null,
  errorMessages: null,
};

function depositApi(twPrequery: unknown, frPrequery: unknown): EsunPortalApi {
  return {
    postIesc: async (path) => {
      if (path === "common/isCardholder")
        return { body: { rtnCode: "S", credit: false } };
      throw new Error(`unexpected IESC request: ${path}`);
    },
    postPortal: async (path) =>
      path.endsWith("/preQueryTWTransactionDetail")
        ? twPrequery
        : path.endsWith("/preQueryFRTransactionDetail")
          ? frPrequery
          : { resultCode: "0000" },
    readRealtime: async () => {
      throw new Error("unexpected realtime request");
    },
  };
}

describe("E.SUN deposit accounts", () => {
  it("skips TWD and foreign deposits the customer does not hold, but fails on the other currency's notice", async () => {
    const snapshot = await collectEsunSnapshot(
      depositApi(noTwdAccount, noForeignAccount),
    );
    expect(snapshot.twDeposits).toEqual([]);
    expect(snapshot.frDeposits).toEqual([]);
    for (const [tw, fr] of [
      [noForeignAccount, noForeignAccount],
      [noTwdAccount, noTwdAccount],
    ])
      await expect(collectEsunSnapshot(depositApi(tw, fr))).rejects.toThrow(
        "E.SUN portal deposit-prequery failed (S001).",
      );
  });
});

function unclosedBillApi(lastBillYearMonth: string): EsunPortalApi {
  return {
    ...depositApi(noTwdAccount, noForeignAccount),
    postIesc: async (path, body) => {
      if (path === "common/isCardholder")
        return { body: { rtnCode: "S", credit: true } };
      if (path === "cardBill/getLastBillYearMonth")
        return { body: { rtnCode: "S", lastBillYearMonth } };
      if (path === "creditBill/getSummaryResult")
        return body.billPeriod === lastBillYearMonth
          ? { status: "CARD-2026", msg: ["本月尚未結帳"] }
          : {
              status: "200",
              body: { rtnCode: "S", requestedPeriod: body.billPeriod },
            };
      return { body: { rtnCode: "S" } };
    },
    readRealtime: async () => ({
      body: "{}",
      payload: { body: { rtnCode: "S" } },
    }),
  };
}

describe("E.SUN latest bill", () => {
  it.each([
    ["202611", "202610", "2026-10"],
    ["202601", "202512", "2025-12"],
  ])(
    "uses the previous statement when %s has not closed yet",
    async (latest, previous, billingPeriod) => {
      const snapshot = await collectEsunSnapshot(unclosedBillApi(latest));

      expect(snapshot.billPeriod).toBe(previous);
      expect(snapshot.billSummary).toMatchObject({
        body: { requestedPeriod: previous },
      });
      expect(readEsunCardBalances(snapshot).billingPeriod).toBe(billingPeriod);
    },
  );
});

type IescRequest = { path: string; body: Record<string, unknown> };

function realtimeDetail(cardNo: string, merchantName: string, amount: number) {
  return {
    cardNo,
    merchantName,
    transMonthDay: "0703",
    transTime: "120000",
    paymentAmount: amount,
    paymentCurrency: "TWD",
  };
}

function realtimePayload(
  cards: Array<{ cardNo?: string; conversionCardNo?: string }>,
  details: ReturnType<typeof realtimeDetail>[],
) {
  return {
    body: {
      rtnCode: "S",
      cardInfoList: cards,
      transList: [{ year: "2026", month: "07", transDetailList: details }],
    },
  };
}

function multiCardApi(
  defaultRealtime: unknown,
  filterResult: (body: Record<string, unknown>) => unknown,
  requests: IescRequest[],
): EsunPortalApi {
  return {
    ...depositApi(noTwdAccount, noForeignAccount),
    postIesc: async (path, body) => {
      requests.push({ path, body });
      if (path === "common/isCardholder")
        return { body: { rtnCode: "S", credit: true } };
      if (path === "realTime/getFilterResult") return filterResult(body);
      return { body: { rtnCode: "S" } };
    },
    readRealtime: async () => ({
      body: JSON.stringify({ cardType: "C" }),
      payload: defaultRealtime,
    }),
  };
}

function filterRequests(requests: IescRequest[]) {
  return requests.filter(
    (request) => request.path === "realTime/getFilterResult",
  );
}

function realtimeStoreNames(snapshot: EsunSnapshot) {
  return buildEsunCreditTimelinePages(snapshot)
    .flatMap((timeline) => timeline.timelineList ?? [])
    .flatMap((month) => month.txnList ?? [])
    .map((txn) => `${txn.cardNo}:${txn.storeName}:${txn.payAmt}`)
    .sort();
}

const cardA = { cardNo: "****1111", conversionCardNo: "fixture-a" };
const cardB = { cardNo: "****2222", conversionCardNo: "fixture-b" };
const cardC = { cardNo: "****3333", conversionCardNo: "fixture-c" };

describe("E.SUN realtime transactions for every card", () => {
  it("keeps single-card accounts on the default request only", async () => {
    const requests: IescRequest[] = [];
    const snapshot = await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [cardA],
          [realtimeDetail("****1111", "Merchant A", 120)],
        ),
        () => {
          throw new Error("unexpected filter request");
        },
        requests,
      ),
    );

    expect(filterRequests(requests)).toEqual([]);
    expect(snapshot.otherCardsRealtime).toEqual([]);
    expect(realtimeStoreNames(snapshot)).toEqual(["****1111:Merchant A:120"]);
  });

  it("asks getFilterResult for each card missing from the default response", async () => {
    const requests: IescRequest[] = [];
    const snapshot = await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [cardA, cardB, cardC],
          [realtimeDetail("****1111", "Merchant A", 120)],
        ),
        (body) =>
          body.conversionCardNo === "fixture-b"
            ? realtimePayload(
                [cardA, cardB, cardC],
                [realtimeDetail("****2222", "Merchant B", 80)],
              )
            : realtimePayload([cardA, cardB, cardC], []),
        requests,
      ),
    );

    expect(filterRequests(requests).map((request) => request.body)).toEqual([
      { conversionCardNo: "fixture-b", cardType: "C" },
      { conversionCardNo: "fixture-c", cardType: "C" },
    ]);
    expect(realtimeStoreNames(snapshot)).toEqual([
      "****1111:Merchant A:120",
      "****2222:Merchant B:80",
    ]);
  });

  it("does not query cards already present in the default response", async () => {
    const requests: IescRequest[] = [];
    await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [cardA, cardB],
          [
            realtimeDetail("****1111", "Merchant A", 120),
            realtimeDetail("****2222", "Merchant B", 80),
          ],
        ),
        () => {
          throw new Error("unexpected filter request");
        },
        requests,
      ),
    );

    expect(filterRequests(requests)).toEqual([]);
  });

  it("drops rows of other cards when the bank falls back to the default card", async () => {
    const requests: IescRequest[] = [];
    const snapshot = await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [cardA, cardB],
          [realtimeDetail("****1111", "Merchant A", 120)],
        ),
        () =>
          realtimePayload(
            [cardA, cardB],
            [realtimeDetail("****1111", "Merchant A", 120)],
          ),
        requests,
      ),
    );

    expect(realtimeStoreNames(snapshot)).toEqual(["****1111:Merchant A:120"]);
  });

  it("keeps the default card's rows when another card's request fails", async () => {
    const requests: IescRequest[] = [];
    const snapshot = await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [cardA, cardB],
          [realtimeDetail("****1111", "Merchant A", 120)],
        ),
        () => ({ status: "CARD-9999", msg: ["error"] }),
        requests,
      ),
    );

    expect(filterRequests(requests)).toHaveLength(1);
    expect(realtimeStoreNames(snapshot)).toEqual(["****1111:Merchant A:120"]);
  });

  it("skips cards without a conversion number or with an ambiguous masked number", async () => {
    const requests: IescRequest[] = [];
    await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [
            cardA,
            { cardNo: "****2222" },
            { cardNo: "****3333", conversionCardNo: "fixture-c" },
            { cardNo: "****3333", conversionCardNo: "fixture-d" },
          ],
          [realtimeDetail("****1111", "Merchant A", 120)],
        ),
        () => {
          throw new Error("unexpected filter request");
        },
        requests,
      ),
    );

    expect(filterRequests(requests)).toEqual([]);
  });

  it("keeps same-day same-amount purchases on another card as separate rows", async () => {
    const requests: IescRequest[] = [];
    const snapshot = await collectEsunSnapshot(
      multiCardApi(
        realtimePayload(
          [cardA, cardB],
          [realtimeDetail("****1111", "Merchant A", 120)],
        ),
        () =>
          realtimePayload(
            [cardA, cardB],
            [
              realtimeDetail("****2222", "Merchant B", 50),
              {
                ...realtimeDetail("****2222", "Merchant B", 50),
                transTime: "130000",
              },
            ],
          ),
        requests,
      ),
    );

    const pages = buildEsunCreditTimelinePages(snapshot);
    const cardBRows = pages
      .flatMap((timeline) => timeline.timelineList ?? [])
      .flatMap((month) => month.txnList ?? [])
      .filter((txn) => txn.cardNo === "****2222");
    expect(cardBRows).toHaveLength(2);
    expect(cardBRows.map((txn) => txn.acfg)).toEqual(["未入帳", "未入帳"]);
  });

  it("logs only aggregate counts", async () => {
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    try {
      await collectEsunSnapshot(
        multiCardApi(
          realtimePayload(
            [cardA, cardB],
            [realtimeDetail("****1111", "Merchant A", 120)],
          ),
          () =>
            realtimePayload(
              [cardA, cardB],
              [realtimeDetail("****2222", "Merchant B", 80)],
            ),
          [],
        ),
      );
    } finally {
      console.log = original;
    }

    const event = logs.find((line) =>
      line.includes("esun_other_cards_realtime"),
    );
    expect(event && JSON.parse(event)).toEqual({
      event: "esun_other_cards_realtime",
      loaded: 1,
      failed: 0,
      skipped: 0,
    });
    expect(logs.join("\n")).not.toMatch(/1111|2222|fixture-|Merchant/);
  });
});
