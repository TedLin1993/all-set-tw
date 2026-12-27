import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseObankData } from "../../../src/sources/obank/protocol";

// 合成 fixture：帳號為虛構數字，只驗證名稱欄位帶完整帳號時不會外流。
const savingsNo = "90123456781234";
const timeDepositNo = "90876543215678";

describe("王道帳戶名稱不含完整帳號", () => {
  it("活存與定存名稱帶完整帳號時只保留名稱與末四碼", () => {
    const data = parseObankData({
      demandDeposits: {
        rsData: {
          userAccounts: [
            {
              accountNo: savingsNo,
              accountItems: [
                {
                  accountItemNo: "ITEM-1",
                  acctNo: savingsNo,
                  curr: "TWD",
                  actBal: 1000,
                  accountName: `數位帳戶 ${savingsNo}`,
                },
              ],
            },
          ],
        },
      },
      timeDeposits: {
        rsData: {
          repeats: [
            {
              tdAccountNumber: timeDepositNo,
              currency: "TWD",
              workingBalance: 50000,
              productName: `定期存款${timeDepositNo}`,
            },
          ],
        },
      },
    });

    expect(data.bankAccounts.map((account) => account.accountName)).toEqual([
      "數位帳戶 末四碼 1234",
      "定期存款 末四碼 5678",
    ]);
    const serialized = JSON.stringify(data.bankAccounts);
    expect(serialized).not.toContain(savingsNo);
    expect(serialized).not.toContain(timeDepositNo);
  });
});

describe("王道交易名稱", () => {
  function parseTransaction(fields: Record<string, string>) {
    const data = parseObankData({
      demandDeposits: {
        rsData: {
          userAccounts: [
            {
              accountNo: savingsNo,
              accountItems: [
                {
                  accountItemNo: "ITEM-1",
                  acctNo: savingsNo,
                  curr: "TWD",
                  actBal: 1000,
                },
              ],
            },
          ],
        },
      },
      transactionResponses: [
        {
          rsData: {
            subAccountItemNo: "ITEM-1",
            curry: "TWD",
            despositTxnDetails: [
              {
                txnDate: "2026/01/02",
                txnAmount: "-100.0",
                memo: "",
                displayMemo: "&nbsp;",
                ...fields,
              },
            ],
          },
        },
      ],
    });
    expect(data.bankTransactions).toHaveLength(1);
    return data.bankTransactions[0]!;
  }

  it.each([
    [{}, "王道銀行交易"],
    [{ txnDesc: "帳戶扣款", ftBankName: "", ftAcctNo: "" }, "帳戶扣款"],
    [
      { txnDesc: "轉出", ftBankName: "範例銀行", ftAcctNo: "0090123456785678" },
      "轉出－範例銀行 ****5678",
    ],
    [
      { txnDesc: "轉入", ftBankName: "範例銀行", ftAcctNo: "00901234***45678" },
      "轉入－範例銀行 ****5678",
    ],
  ])("無備註時以轉帳資訊組成名稱，且 sourceId 不變：%j", (fields, name) => {
    const transaction = parseTransaction(fields);
    const hash = createHash("sha256")
      .update(`${transaction.accountId}:2026-01-02:-100:&nbsp;:`)
      .digest("hex")
      .slice(0, 16);
    expect(transaction.description).toBe(name);
    expect(transaction.sourceId).toBe(`obank:deposit:tx:${hash}:1`);
  });

  it("備註為空字串時同樣使用轉帳資訊", () => {
    expect(
      parseTransaction({ displayMemo: "", txnDesc: "轉出" }).description,
    ).toBe("轉出");
  });

  it("通用備註 Account 改用交易說明，且 sourceId 不變", () => {
    const transaction = parseTransaction({
      memo: "Account",
      displayMemo: "Account",
      txnDesc: "帳戶存入",
    });
    const hash = createHash("sha256")
      .update(`${transaction.accountId}:2026-01-02:-100:Account:`)
      .digest("hex")
      .slice(0, 16);
    expect(transaction.description).toBe("帳戶存入");
    expect(transaction.sourceId).toBe(`obank:deposit:tx:${hash}:1`);
  });

  it("有備註時沿用備註，且不保存對方完整帳號", () => {
    const transaction = parseTransaction({
      memo: "房租",
      displayMemo: "房租",
      txnDesc: "轉出",
      ftBankName: "範例銀行",
      ftAcctNo: "0090123456785678",
      diplayAcct: "範例銀行 0090123456785678",
    });
    expect(transaction.description).toBe("房租");
    expect(JSON.stringify(transaction)).not.toContain("0090123456785678");
  });
});
