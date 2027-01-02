import { expect, it } from "vitest";
import { rebuildBankDepositHistory } from "../../../src/features/net-worth/service";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";
import {
  bankAccountRecord,
  bankBalanceSnapshotRecord,
} from "../../../src/features/sync/record-mapper";
import { prepareSkbankTransferWrite } from "../../../src/sources/taishin/skbank-transfer";
import { createTestD1 } from "../../helpers/d1";

// 合成資料：日期、金額與識別碼皆為虛構。
type Row = {
  id: string;
  type: "savings" | "time_deposit" | "credit";
  currency?: string;
  balance: number;
};

function write(connectorId: "skbank" | "taishin", rows: Row[], now: string) {
  const accounts = rows.map(({ id, type, currency = "TWD" }) => ({
    sourceId: id,
    institutionName: "測試銀行",
    accountName: "測試帳戶",
    accountType: type,
    currency,
  }));
  return {
    accounts,
    records: [
      ...accounts.map((account) =>
        bankAccountRecord(connectorId, account, now),
      ),
      ...rows.map(({ id, currency = "TWD", balance }) =>
        bankBalanceSnapshotRecord(
          connectorId,
          {
            accountId: id,
            sourceId: `${id}:${now}`,
            balance,
            currency,
            asOfAt: now,
          },
          now,
        ),
      ),
    ],
  };
}

async function syncTaishin(db: D1Database, rows: Row[], now: string) {
  const { accounts, records } = write("taishin", rows, now);
  const transfer = await prepareSkbankTransferWrite(db, accounts, now);
  await persistStagedSyncWrite(db, {
    records: [...records, ...transfer.records],
    afterPromoteStatements: transfer.afterPromoteStatements,
  });
  await rebuildBankDepositHistory(db, [now.slice(0, 10)]);
}

async function activeSkbank(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT source_id AS id FROM bank_accounts
       WHERE connector_id = 'skbank' AND inactive_at IS NULL ORDER BY id`,
    )
    .all<{ id: string }>();
  return results.map(({ id }) => id);
}

async function history(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT date, net_worth AS value FROM net_worth_history
       WHERE source = 'bank' AND asset_type = 'deposit' ORDER BY date`,
    )
    .all<{ date: string; value: number }>();
  return results.map(({ date, value }) => [date, value]);
}

it("台新接手後停用舊新光帳戶，並修正重複計算的存款走勢", async () => {
  const { binding: db, mf } = await createTestD1();
  try {
    const own = { id: "ts:own", type: "savings" as const, balance: 100 };
    const moved = { id: "ts:moved", type: "savings" as const, balance: 5000 };
    await persistStagedSyncWrite(db, {
      records: write(
        "skbank",
        [
          { id: "sk:twd", type: "savings", balance: 5000 },
          { id: "sk:usd", type: "savings", currency: "USD", balance: 20 },
          { id: "sk:empty", type: "savings", currency: "JPY", balance: 0 },
          { id: "sk:deposit", type: "time_deposit", balance: 30000 },
          { id: "sk:card", type: "credit", balance: -800 },
        ],
        "2026-12-30T00:30:00.000Z",
      ).records,
    });

    // 合併前就有的台新帳戶不代表已接手，只停用沒有餘額的帳戶。
    await syncTaishin(db, [own], "2026-12-31T00:30:00.000Z");
    expect(await activeSkbank(db)).toEqual([
      "sk:card",
      "sk:deposit",
      "sk:twd",
      "sk:usd",
    ]);

    // 前一版已同步到轉入帳戶，造成 1/2 重複計算。
    await persistStagedSyncWrite(db, {
      records: write("taishin", [own, moved], "2027-01-02T00:30:00.000Z")
        .records,
    });
    await rebuildBankDepositHistory(db, ["2027-01-02"]);
    expect(await history(db)).toEqual([
      ["2026-12-31", 35100],
      ["2027-01-02", 40100],
    ]);

    await syncTaishin(db, [own, moved], "2027-01-03T00:30:00.000Z");
    expect(await activeSkbank(db)).toEqual(["sk:card", "sk:deposit", "sk:usd"]);
    const corrected = [
      ["2026-12-31", 35100],
      ["2027-01-02", 35100],
      ["2027-01-03", 35100],
    ];
    expect(await history(db)).toEqual(corrected);

    await syncTaishin(db, [own, moved], "2027-01-03T01:30:00.000Z");
    expect(await history(db)).toEqual(corrected);
  } finally {
    await mf.dispose();
  }
});
