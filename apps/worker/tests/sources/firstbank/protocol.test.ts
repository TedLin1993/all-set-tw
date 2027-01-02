import { describe, expect, it } from "vitest";
import {
  mergeFirstbankRecentPaymentResponses,
  parseFirstbankData,
} from "../../../src/sources/firstbank/protocol";

const NOW = new Date("2026-10-03T03:00:00Z");
const ILEO_ACCOUNT = "112233445566";
const MAIN_ACCOUNT = "665544332211";
const CARD_NUMBER = "4111111111113456";

const depositOverviewHtml = `
  <table>
    <tr class="ResultHeader">
      <td>分行</td><td>帳戶<br>類別</td><td>帳號<br>與暱稱</td>
      <td>幣別</td><td>帳面<br>餘額</td><td>可用<br>餘額</td><td>其他功能</td>
    </tr>
    <tr class="ResultContent">
      <td>合成分行</td><td>iLEO 帳戶</td><td>${ILEO_ACCOUNT}</td>
      <td>新臺幣</td><td>3,000</td><td>3,000</td><td>-</td>
    </tr>
    <tr class="ResultContent">
      <td>合成分行</td><td>金如意</td><td>${MAIN_ACCOUNT}</td>
      <td>新臺幣</td><td>60,000</td><td>60,000</td><td>-</td>
    </tr>
  </table>
`;

/**
 * 版面取自 Worker 實際送進 parser 的 010103 內容：Worker 只保留 <table>，交易時間
 * 說明與「帳號」都在表格內，且說明排在帳號前面；帳號與金額為合成資料。
 */
function transactionPage(accountNumber: string, deposit: string) {
  return `
    <table>
      <tr><td>交易明細起迄日 自115/9/10起，帳戶交易明細查詢提供交易時間資訊。</td></tr>
      <tr><td>帳號 ${accountNumber}</td></tr>
    </table>
    <table>
      <tr class="ResultHeader">
        <td>交易<br>日期</td><td>交易類別</td><td>支出<br>金額</td>
        <td>存入<br>金額</td><td>餘額</td><td>狀態</td><td>備註</td><td>摘要</td>
      </tr>
      <tr class="ResultContent">
        <td>2026/09/30 10:20:30</td><td>轉帳存入</td><td>0</td><td>${deposit}</td>
        <td>9,999</td><td>正常</td><td>合成匯款</td><td>存入</td>
      </tr>
    </table>
  `;
}

function accountIdFor(
  result: ReturnType<typeof parseFirstbankData>,
  accountNumber: string,
) {
  return result.bankAccounts.find((account) =>
    account.sourceId.includes(`:${accountNumber.slice(-4)}:`),
  )?.sourceId;
}

function cardResponse(messageId: string, key: string, records: unknown[]) {
  return {
    HEAD: { MSGID: messageId, RETURNCODE: "0000" },
    CONTENT: { [key]: records },
  };
}

function billRecord(
  billingPeriod: string,
  paymentDueDate: string,
  statementAmount: number,
  statementClosingDate?: string,
) {
  return {
    CardNo: CARD_NUMBER,
    BillingPeriod: billingPeriod,
    PayEndDate: paymentDueDate,
    TotalAmount: statementAmount,
    ...(statementClosingDate ? { BillDate: statementClosingDate } : {}),
  };
}

function paymentRecord(date: string, amount: number) {
  return { CardNo: CARD_NUMBER, PayDate: date, Amount: amount };
}

function parseCardData(bills: unknown[], payments: unknown[]) {
  return parseFirstbankData(
    {
      cardBill: cardResponse("CMSQRY0014", "BillRecords", bills),
      recentPayments: cardResponse("CMSQRY0006", "Records", payments),
    },
    NOW,
  );
}

function billForPeriod(
  result: ReturnType<typeof parseFirstbankData>,
  billingPeriod: string,
) {
  return result.creditCardBills.find(
    (bill) => bill.billingPeriod === billingPeriod,
  );
}

describe("第一銀行交易明細", () => {
  it("說明文字排在帳號前面時，多個存款帳戶仍依頁面帳號對應明細", () => {
    const result = parseFirstbankData(
      {
        depositOverviewHtml,
        transactionHistoryHtml: transactionPage(ILEO_ACCOUNT, "5"),
      },
      NOW,
    );
    expect(result.bankTransactions).toHaveLength(1);
    expect(result.bankTransactions[0]).toMatchObject({
      accountId: accountIdFor(result, ILEO_ACCOUNT),
      amount: 5,
    });
  });

  it("逐帳號查詢的明細頁各自寫入對應的存款帳戶", () => {
    const result = parseFirstbankData(
      {
        depositOverviewHtml,
        transactionHistoryHtml: [
          transactionPage(ILEO_ACCOUNT, "5"),
          transactionPage(MAIN_ACCOUNT, "72,000"),
        ],
      },
      NOW,
    );
    expect(
      result.bankTransactions.map(({ accountId, amount }) => ({
        accountId,
        amount,
      })),
    ).toEqual([
      { accountId: accountIdFor(result, ILEO_ACCOUNT), amount: 5 },
      { accountId: accountIdFor(result, MAIN_ACCOUNT), amount: 72000 },
    ]);
  });
});

describe("第一銀行信用卡帳單繳款", () => {
  it("月份對不到的舊繳款不回退配給任一帳單", () => {
    const result = parseCardData(
      [billRecord("202612", "20261218", 1656)],
      [paymentRecord("20261119", 3446)],
    );
    const bill = result.creditCardBills[0];

    expect(bill).toMatchObject({
      billingPeriod: "2026-12",
      statementAmount: 1656,
      paymentDueDate: "2026-12-18",
    });
    expect(bill?.paidAmount).toBeUndefined();
    expect(bill?.isPaid).toBeUndefined();
  });

  it("付款月份同時碰到新帳單期與舊帳單到期月時選到期帳單，並累加部分付款", () => {
    const result = parseCardData(
      [
        billRecord("202611", "20261218", 4446, "20261128"),
        billRecord("202612", "20270118", 9000, "20261228"),
      ],
      [paymentRecord("20261205", 3000), paymentRecord("20261209", 1446)],
    );

    expect(billForPeriod(result, "2026-11")).toMatchObject({
      paidAmount: 4446,
      isPaid: true,
    });
    expect(billForPeriod(result, "2026-12")?.paidAmount).toBeUndefined();
    expect(billForPeriod(result, "2026-12")?.isPaid).toBeUndefined();
  });

  it("同月跨期時，新一期結帳後的付款不累加到已繳清的上期", () => {
    const result = parseCardData(
      [
        billRecord("202611", "20261218", 1000, "20261128"),
        billRecord("202612", "20270118", 2000, "20261228"),
      ],
      // 刻意讓銀行回應由新到舊，驗證配款依付款日期處理。
      [paymentRecord("20261229", 1500), paymentRecord("20261205", 1000)],
    );

    expect(billForPeriod(result, "2026-11")).toMatchObject({
      paidAmount: 1000,
      isPaid: true,
    });
    expect(billForPeriod(result, "2026-12")?.paidAmount).toBeUndefined();
    expect(billForPeriod(result, "2026-12")?.isPaid).toBeUndefined();
  });

  it("缺少結帳日時，已繳清的到期帳單也不再累加後續付款", () => {
    const result = parseCardData(
      [
        billRecord("202611", "20261218", 1000),
        billRecord("202612", "20270118", 2000),
      ],
      [paymentRecord("20261229", 1500), paymentRecord("20261205", 1000)],
    );

    expect(billForPeriod(result, "2026-11")).toMatchObject({
      paidAmount: 1000,
      isPaid: true,
    });
    expect(billForPeriod(result, "2026-12")?.paidAmount).toBeUndefined();
    expect(billForPeriod(result, "2026-12")?.isPaid).toBeUndefined();
  });

  it("重複的近期繳款回應只計入一次", () => {
    const payment = paymentRecord("20261205", 1000);
    const response = cardResponse("CMSQRY0006", "Records", [payment]);
    const result = parseFirstbankData(
      {
        cardBill: cardResponse("CMSQRY0014", "BillRecords", [
          billRecord("202611", "20261218", 2000, "20261128"),
        ]),
        recentPayments: mergeFirstbankRecentPaymentResponses(
          response,
          cardResponse("CMSQRY0006", "Records", [{ ...payment }]),
        ),
      },
      NOW,
    );

    expect(billForPeriod(result, "2026-11")).toMatchObject({
      paidAmount: 1000,
      isPaid: false,
    });
    expect(result.bankTransactions).toHaveLength(1);
  });

  it("部分重疊的近期繳款回應只補上未出現的紀錄", () => {
    const sharedPayment = paymentRecord("20261206", 500);
    const result = parseFirstbankData(
      {
        cardBill: cardResponse("CMSQRY0014", "BillRecords", [
          billRecord("202611", "20261218", 2000, "20261128"),
        ]),
        recentPayments: mergeFirstbankRecentPaymentResponses(
          cardResponse("CMSQRY0006", "Records", [
            paymentRecord("20261205", 1000),
            sharedPayment,
          ]),
          cardResponse("CMSQRY0006", "Records", [
            { ...sharedPayment },
            paymentRecord("20261207", 500),
          ]),
        ),
      },
      NOW,
    );

    expect(billForPeriod(result, "2026-11")).toMatchObject({
      paidAmount: 2000,
      isPaid: true,
    });
    expect(result.bankTransactions).toHaveLength(3);
  });

  it("單一回應內兩筆合法的同日同額繳款都保留", () => {
    const result = parseCardData(
      [billRecord("202611", "20261218", 2000, "20261128")],
      [paymentRecord("20261205", 1000), paymentRecord("20261205", 1000)],
    );

    expect(billForPeriod(result, "2026-11")).toMatchObject({
      paidAmount: 2000,
      isPaid: true,
    });
    expect(result.bankTransactions).toHaveLength(2);
    expect(result.bankTransactions[0]?.sourceId).not.toBe(
      result.bankTransactions[1]?.sourceId,
    );
    expect(result.bankTransactions[1]?.sourceId).toMatch(/:2$/);
  });

  it("帳單沒有消費、讀不到卡號時仍使用同一個帳戶與繳款識別，且不把上期繳款算成溢繳", () => {
    const payment = { PayDate: "20260525", Amount: 700 };
    const billed = parseCardData(
      [billRecord("202605", "20260525", 700, "20260510")],
      [payment],
    );
    const empty = parseCardData(
      [
        {
          BillingPeriod: "202606",
          PayEndDate: "20260625",
          BillDate: "20260610",
          TotalAmount: 0,
        },
      ],
      [payment],
    );

    for (const result of [billed, empty]) {
      expect(result.bankAccounts.map((account) => account.sourceId)).toEqual([
        "credit:firstbank:main",
      ]);
      expect(result.bankBalanceSnapshots).toMatchObject([
        { accountId: "credit:firstbank:main", balance: 0 },
      ]);
    }
    expect(empty.bankTransactions[0]?.sourceId).toBe(
      billed.bankTransactions[0]?.sourceId,
    );
  });

  it("多張卡共用帳戶，消費標示末四碼且負債合併計算", () => {
    const purchase = (cardNo: string, amount: number) => ({
      CardNo: cardNo,
      TransDate: "2026/10/01",
      AcctAmount: amount,
      TransDetail: "合成商店",
    });
    const result = parseFirstbankData(
      {
        cardBill: cardResponse("CMSQRY0014", "BillRecords", [
          billRecord("202609", "20261018", 1000, "20260928"),
          {
            ...billRecord("202609", "20261018", 300, "20260928"),
            CardNo: "4111111111117890",
            CreditLimit: 50000,
          },
        ]),
        cardUnbilled: cardResponse("CMSQRY0008", "Records", [
          purchase(CARD_NUMBER, 200),
          purchase("4111111111117890", 50),
        ]),
      },
      NOW,
    );

    expect(result.bankAccounts).toMatchObject([{ creditLimit: 50000 }]);
    expect(result.bankAccounts).toHaveLength(1);
    expect(result.creditCardBills).toMatchObject([{ statementAmount: 1300 }]);
    expect(result.bankBalanceSnapshots).toMatchObject([{ balance: -1550 }]);
    expect(
      result.bankTransactions.map(({ cardLast4, amount }) => [
        cardLast4,
        amount,
      ]),
    ).toEqual([
      ["3456", -200],
      ["7890", -50],
    ]);
  });

  it("繳款格式變更時不列出含驗證字樣或長數字的欄位名稱", () => {
    expect(() =>
      parseCardData(
        [],
        [{ PayDate: "invalid", Amount: 1, OTP: "N", [CARD_NUMBER]: {} }],
      ),
    ).toThrow("（第 1 筆；keys=Amount,PayDate; date=missing; amount=ok）");
  });
});
