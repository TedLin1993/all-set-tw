import { describe, expect, it } from "vitest";
import {
  bankAccountRecord,
  bankBalanceSnapshotRecord,
  bankTransactionRecord,
} from "../../../src/features/sync/record-mapper";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";
import { prepareObankTimeDepositWrite } from "../../../src/sources/obank/time-deposits";
import { createTestD1 } from "../../helpers/d1";

// 合成資料：日期、金額與識別碼皆為虛構。
const SAVINGS = "bank:obank:savings:0001:demo:TWD";

type Deposit = { id: string; balance: number; openedDate: string };
type Row = { id: string; date: string; amount: number; memo?: string };

async function sync(
  db: D1Database,
  now: string,
  deposits: Deposit[],
  rows: Row[],
) {
  const bankAccounts = [
    { sourceId: SAVINGS, accountType: "savings" as const },
    ...deposits.map((deposit) => ({
      sourceId: deposit.id,
      accountType: "time_deposit" as const,
      openedDate: deposit.openedDate,
    })),
  ].map((account) => ({
    ...account,
    institutionName: "王道銀行",
    accountName: "測試帳戶",
    currency: "TWD",
  }));
  const bankBalanceSnapshots = [{ id: SAVINGS, balance: 1 }, ...deposits].map(
    ({ id, balance }) => ({
      accountId: id,
      sourceId: `${id}:${now}`,
      balance,
      currency: "TWD",
      asOfAt: now,
    }),
  );
  const bankTransactions = rows.map(({ id, date, amount, memo }) => ({
    accountId: SAVINGS,
    sourceId: id,
    postedDate: date,
    amount,
    currency: "TWD",
    description: memo ?? "帳戶存入",
    status: "posted" as const,
    raw: { memo: memo ?? "Account" },
  }));
  const write = await prepareObankTimeDepositWrite(
    db,
    {
      records: [],
      bankAccounts,
      bankBalanceSnapshots,
      bankTransactions,
      timeDepositsComplete: true,
    },
    now,
  );
  await persistStagedSyncWrite(db, {
    records: [
      ...write.records,
      ...bankAccounts.map((account) =>
        bankAccountRecord("obank", account, now),
      ),
      ...bankBalanceSnapshots.map((snapshot) =>
        bankBalanceSnapshotRecord("obank", snapshot, now),
      ),
      ...write.transactions.map((transaction) =>
        bankTransactionRecord("obank", transaction, now),
      ),
    ],
    afterPromoteStatements: write.afterPromoteStatements,
    finalizeStatements: [],
  });
  const saved = await db
    .prepare(
      `SELECT p.source_id AS id, p.description, count(t.id) AS pairs
       FROM bank_transactions p
       LEFT JOIN bank_transactions t ON t.transfer_peer_id = p.id
       WHERE p.account_id = (SELECT id FROM bank_accounts WHERE source_id = ?)
       GROUP BY p.id ORDER BY p.source_id`,
    )
    .bind(SAVINGS)
    .all<{ id: string; description: string; pairs: number }>();
  return saved.results.map((row) => [row.id, row.description, row.pairs]);
}

describe("王道定存與活存交易配對", () => {
  it("假日到期提前列出時仍配對本金與利息，之後同步維持結果", async () => {
    const { binding: db, mf } = await createTestD1();
    try {
      const deposit = { id: "td:1", balance: 30000, openedDate: "2026-01-05" };
      const opened = { id: "a-open", date: "2026-01-05", amount: -30000 };
      await sync(db, "2026-03-05T00:30:00.000Z", [deposit], [opened]);
      // 存單先撤下，交易隔次同步才出現，且入帳日在未來。
      await sync(db, "2026-03-06T00:30:00.000Z", [], [opened]);
      const rows = [
        opened,
        { id: "b-principal", date: "2026-03-08", amount: 30000 },
        { id: "c-interest", date: "2026-03-08", amount: 120 },
        { id: "d-memo", date: "2026-03-08", amount: 50, memo: "聚餐" },
      ];
      const expected = [
        ["a-open", "轉入定存", 1],
        ["b-principal", "定存本金轉回", 1],
        ["c-interest", "定存利息", 0],
        ["d-memo", "聚餐", 0],
      ];
      expect(await sync(db, "2026-03-07T00:30:00.000Z", [], rows)).toEqual(
        expected,
      );
      expect(await sync(db, "2026-03-09T00:30:00.000Z", [], rows)).toEqual(
        expected,
      );
    } finally {
      await mf.dispose();
    }
  });

  it("同日同額的存單與交易筆數相同才逐一配對，筆數不同時不配對也不當成利息", async () => {
    const { binding: db, mf } = await createTestD1();
    try {
      const deposits = [
        { id: "td:1", balance: 20000, openedDate: "2026-01-05" },
        { id: "td:2", balance: 20000, openedDate: "2026-01-05" },
        { id: "td:3", balance: 50000, openedDate: "2026-01-05" },
      ];
      const opened = [
        { id: "a-open-1", date: "2026-01-05", amount: -20000 },
        { id: "a-open-2", date: "2026-01-05", amount: -20000 },
      ];
      expect(
        await sync(db, "2026-01-06T00:30:00.000Z", deposits, opened),
      ).toEqual([
        ["a-open-1", "轉入定存", 1],
        ["a-open-2", "轉入定存", 1],
      ]);
      expect(
        await sync(
          db,
          "2026-03-05T00:30:00.000Z",
          [],
          [
            { id: "b-20000", date: "2026-03-05", amount: 20000 },
            { id: "b-50000", date: "2026-03-05", amount: 50000 },
          ],
        ),
      ).toEqual([
        ["a-open-1", "轉入定存", 1],
        ["a-open-2", "轉入定存", 1],
        ["b-20000", "帳戶存入", 0],
        ["b-50000", "定存本金轉回", 1],
      ]);
    } finally {
      await mf.dispose();
    }
  });

  it("同額候選之一不再回傳時，仍保留歧義而不配對", async () => {
    const { binding: db, mf } = await createTestD1();
    try {
      const deposit = { id: "td:1", balance: 30000, openedDate: "2026-01-05" };
      const first = { id: "a", date: "2026-03-06", amount: 30000 };
      const second = { id: "b", date: "2026-03-09", amount: 30000 };
      await sync(db, "2026-03-05T00:30:00.000Z", [deposit], []);
      const expected = [
        ["a", "帳戶存入", 0],
        ["b", "帳戶存入", 0],
      ];
      expect(
        await sync(db, "2026-03-06T00:30:00.000Z", [], [first, second]),
      ).toEqual(expected);
      expect(await sync(db, "2026-06-08T00:30:00.000Z", [], [second])).toEqual(
        expected,
      );
    } finally {
      await mf.dispose();
    }
  });
});
