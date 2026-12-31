import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { prepareUnbilledCardWrite } from "../../../src/features/sync/card-unbilled-write";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";
import {
  bankAccountRecord,
  bankBalanceSnapshotRecord,
  bankTransactionRecord,
  creditCardBillRecord,
} from "../../../src/features/sync/record-mapper";
import {
  parseHncbApiData,
  type HncbApiPayloads,
} from "../../../src/sources/hncb/protocol";

const detail = (day: string, memo: string, amount: string, card = "") => ({
  txDateMM: "05",
  txDateDD: day,
  valueDate: `05/${day}`,
  txMemo: memo,
  txAmount: amount,
  cardNoMask: card,
});

describe("華南信用卡交易寫入", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;

  beforeEach(async () => {
    const created = await createTestD1();
    db = created.binding;
    dispose = () => created.mf.dispose();
  });
  afterEach(() => dispose());

  const all = async <T>(sql: string) =>
    (await db.prepare(sql).all<T>()).results;
  // 與 sync.ts 相同的寫入順序。
  const sync = async (payloads: HncbApiPayloads, at: string) => {
    const data = parseHncbApiData(payloads, new Date(at));
    const prepared = await prepareUnbilledCardWrite(
      db,
      "hncb",
      [
        ...data.bankAccounts.map((row) => bankAccountRecord("hncb", row, at)),
        ...data.bankBalanceSnapshots.map((row) =>
          bankBalanceSnapshotRecord("hncb", row, at),
        ),
        ...data.bankTransactions.map((row) =>
          bankTransactionRecord("hncb", row, at),
        ),
        ...data.creditCardBills.map((row) =>
          creditCardBillRecord("hncb", row, at),
        ),
      ],
      {
        sourcePattern: "hncb:card:tx:%",
        cardId: (row) => row.card_last4 ?? "main",
        mergeAcrossIds: data.cardUnbilledComplete,
        mergeIntoIncomingBilledOnly: true,
      },
    );
    await persistStagedSyncWrite(db, prepared);
  };
  const transactions = () =>
    all<{ sourceId: string; card: string | null }>(
      `SELECT t.source_id AS sourceId, t.card_last4 AS card
       FROM bank_transactions t
       ORDER BY t.authorized_at, t.source_id`,
    );

  it("沒有卡號的交易在清單順序改變與結帳後都維持一筆", async () => {
    const cardHome = {
      creditCards: [{ cardNo: "****1111" }, { cardNo: "****2222" }],
    };
    const first = detail("02", "商店甲", "100", "****1111");
    const fee = detail("03", "年費", "500");
    const second = detail("05", "商店乙", "200", "****2222");
    const feeRows = async () =>
      (await transactions()).filter((row) => row.sourceId.includes(":500:"));
    await sync(
      { cardHome, unbilled: { details: [first, fee] } },
      "2027-05-04T04:00:00Z",
    );
    await sync(
      { cardHome, unbilled: { details: [second, first, fee] } },
      "2027-05-06T04:00:00Z",
    );
    expect(await feeRows()).toEqual([
      {
        sourceId: "hncb:card:tx:v3:main:2027-05-03:500:unbilled:0",
        card: null,
      },
    ]);
    await sync(
      {
        cardHome,
        unbilled: { noBill: true },
        bills: [
          { billYear: 2027, billMonth: 5, details: [first, fee, second] },
        ],
      },
      "2027-05-25T04:00:00Z",
    );
    expect((await feeRows()).map((row) => row.sourceId)).toEqual([
      "hncb:card:tx:v3:main:2027-05-03:500:bill:2027-05:0",
    ]);
  });
});
