import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";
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

const MAIN = "hncb:credit:hncb:main";
const migration = readFileSync(
  fileURLToPath(
    new URL(
      "../../../migrations/0096_convert_hncb_legacy_card_data.sql",
      import.meta.url,
    ),
  ),
  "utf8",
);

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
    all<{ sourceId: string; card: string | null; note: string | null }>(
      `SELECT t.source_id AS sourceId, t.card_last4 AS card, p.note
       FROM bank_transactions t
       LEFT JOIN bank_transaction_preferences p ON p.transaction_id = t.id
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
        note: null,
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

  describe("migration 0096 升級舊網銀資料", () => {
    const old = "2027-05-20T00:00:00Z";
    const later = "2027-05-21T00:00:00Z";
    const legacyTx = (
      account: string,
      suffix: string,
      day: string,
      amount: number,
      unbilled = false,
      cardLast4: string | undefined = account,
    ) =>
      bankTransactionRecord(
        "hncb",
        {
          accountId: `credit:hncb:${account}`,
          sourceId: `hncb:card:tx:v2:${suffix}`,
          authorizedAt: day,
          postedDate: day,
          amount,
          currency: "TWD",
          description: "舊名稱",
          status: "posted",
          cardLast4,
          raw: unbilled ? { unbilled: true } : { no: "1" },
        },
        old,
      );
    // 5 月帳單已出帳三筆（兩筆同卡同日同額）；未出帳兩筆同額消費與一筆退款；
    // 另有一筆早於可查詢期別的舊消費。
    const billedA = legacyTx(
      "1111",
      "1111:2027-05-02:100:3",
      "2027-05-02",
      -100,
    );
    const billedB = legacyTx(
      "1111",
      "1111:2027-05-02:100:4",
      "2027-05-02",
      -100,
    );
    // 帳單頁沒有卡號時，舊識別碼為 main，卡號只能取自帳戶。
    const billedMain = legacyTx(
      "1111",
      "main:2027-05-03:252.5:5",
      "2027-05-03",
      -252.5,
    );
    billedMain.payload.card_last4 = null;
    const unbilled2 = legacyTx(
      "2222",
      "2222:2027-05-18:300:2",
      "2027-05-18",
      -300,
      true,
    );
    const unbilled10 = legacyTx(
      "2222",
      "2222:2027-05-18:300:10",
      "2027-05-18",
      -300,
      true,
    );
    const refund = legacyTx(
      "2222",
      "2222:2027-05-18:300:11",
      "2027-05-18",
      300,
      true,
    );
    const ancient = legacyTx("1111", "1111:2026-01-05:77:1", "2026-01-05", -77);
    const details = {
      billed: [
        detail("02", "新名稱", "100", "****1111"),
        detail("02", "新名稱", "100", "****1111"),
        detail("03", "新名稱", "252.5", "****1111"),
      ],
      unbilled: [
        detail("18", "新名稱", "300", "****2222"),
        detail("18", "新名稱", "300", "****2222"),
        detail("18", "新名稱", "-300", "****2222"),
      ],
    };
    const cardHome = {
      creditCards: [{ cardNo: "****1111" }, { cardNo: "****2222" }],
    };
    const migrate = () =>
      db.batch(
        unstable_splitSqlQuery(migration)
          .filter((statement) => statement.trim())
          .map((statement) => db.prepare(statement)),
      );
    const note = (id: string, text: string) =>
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences
             (transaction_id, excluded_from_calculation, note, created_at, updated_at)
           VALUES (?, 1, ?, ?, ?)`,
        )
        .bind(id, text, old, old);

    beforeEach(async () => {
      const bill = (card: string, amount: number, at: string) =>
        creditCardBillRecord(
          "hncb",
          {
            accountId: `credit:hncb:${card}`,
            sourceId: "hncb:card:bill:2027-05",
            billingPeriod: "2027-05",
            statementAmount: amount,
            currency: "TWD",
          },
          at,
        );
      // 主要卡由 1111 換成 2222，留下兩個帳戶與同一期的兩筆帳單。
      for (const [card, at, amount] of [
        ["1111", old, 400],
        ["2222", later, 452.5],
      ] as const)
        await persistStagedSyncWrite(db, {
          records: [
            bankAccountRecord(
              "hncb",
              {
                sourceId: `credit:hncb:${card}`,
                accountType: "credit",
                currency: "TWD",
              },
              at,
            ),
            bankBalanceSnapshotRecord(
              "hncb",
              {
                accountId: `credit:hncb:${card}`,
                sourceId: `snapshot:hncb:credit:${card}`,
                balance: -amount,
                currency: "TWD",
                asOfAt: at,
              },
              at,
            ),
            bill(card, amount, at),
          ],
        });
      await persistStagedSyncWrite(db, {
        records: [
          billedA,
          billedB,
          billedMain,
          unbilled2,
          unbilled10,
          refund,
          ancient,
        ],
      });
      await db.batch([
        note(billedMain.recordKey, "已出帳備註"),
        note(unbilled2.recordKey, "未出帳備註"),
        note(ancient.recordKey, "更早的備註"),
        ...[
          ["inv-billed", billedMain.recordKey],
          ["inv-unbilled", unbilled10.recordKey],
        ].flatMap(([invoice, id]) => [
          db
            .prepare(
              `INSERT INTO invoices (id, connector_id, source_id, invoice_date,
                 amount, created_at, updated_at)
               VALUES (?1, 'einvoice', ?1, '2027-05-03', 1, ?2, ?2)`,
            )
            .bind(invoice, old),
          db
            .prepare(
              `INSERT INTO invoice_transaction_preferences
               VALUES (?, ?, 'linked', ?, ?)`,
            )
            .bind(invoice, id, old, old),
        ]),
        ...[billedMain, unbilled2].map(({ recordKey }) =>
          db
            .prepare(
              `INSERT INTO classification_overrides
               VALUES ('override:bank_transaction:' || ?1, 'bank_transaction', ?1, 'food', ?2, ?2)`,
            )
            .bind(recordKey, old),
        ),
        db
          .prepare(
            `INSERT INTO manual_recurring_expenses
               (id, transaction_id, account_id, name, kind, amount, interval_months, next_date)
             VALUES ('plan', ?, 'hncb:credit:hncb:2222', '測試', '訂閱服務', 300, 1, '2027-06-18')`,
          )
          .bind(unbilled2.recordKey),
        db
          .prepare(
            `INSERT OR REPLACE INTO recurring_expense_snapshot
               (id, token, items, analyzed_at) VALUES (1, 'old', ?, ?)`,
          )
          .bind(JSON.stringify([{ accountId: "hncb:credit:hncb:2222" }]), old),
      ]);
    });

    const intact = async () => {
      expect(await all("PRAGMA foreign_key_check")).toEqual([]);
      expect(
        await all("SELECT name FROM sqlite_master WHERE name LIKE '%_0096'"),
      ).toEqual([]);
    };
    const settings = async () => ({
      invoices: await all(
        `SELECT p.invoice_id AS invoice, t.source_id AS tx
         FROM invoice_transaction_preferences p
         JOIN bank_transactions t ON t.id = p.transaction_id ORDER BY 1`,
      ),
      categories: await all(
        `SELECT t.source_id AS tx FROM classification_overrides c
         JOIN bank_transactions t ON t.id = c.target_id ORDER BY 1`,
      ),
      plan: await all(
        `SELECT m.account_id AS account, t.source_id AS tx
         FROM manual_recurring_expenses m
         JOIN bank_transactions t ON t.id = m.transaction_id`,
      ),
    });

    it("帳戶與帳單歸戶，未出帳換成新識別碼，使用者設定跟著移轉", async () => {
      await migrate();
      await intact();
      expect(
        await all("SELECT id FROM bank_accounts WHERE connector_id = 'hncb'"),
      ).toEqual([{ id: MAIN }]);
      expect(
        await all("SELECT account_id, statement_amount FROM credit_card_bills"),
      ).toEqual([{ account_id: MAIN, statement_amount: 452.5 }]);
      expect(
        await all(
          "SELECT DISTINCT account_id FROM bank_balance_snapshots UNION SELECT account_id FROM bank_transactions",
        ),
      ).toEqual([{ account_id: MAIN }]);
      const migrated = await transactions();
      expect(migrated).toHaveLength(7);
      expect(migrated.slice(-3)).toEqual([
        {
          sourceId: "hncb:card:tx:v3:2222:2027-05-18:300:unbilled:0",
          card: "2222",
          note: "未出帳備註",
        },
        {
          sourceId: "hncb:card:tx:v3:2222:2027-05-18:300:unbilled:0:credit",
          card: "2222",
          note: null,
        },
        {
          sourceId: "hncb:card:tx:v3:2222:2027-05-18:300:unbilled:1",
          card: "2222",
          note: null,
        },
      ]);
      expect((await settings()).plan).toEqual([
        {
          account: MAIN,
          tx: "hncb:card:tx:v3:2222:2027-05-18:300:unbilled:0",
        },
      ]);
      expect(
        await all("SELECT analyzed_at FROM recurring_expense_snapshot"),
      ).toEqual([{ analyzed_at: null }]);
    });

    it("升級後第一次同步不重複，也不遺失使用者設定", async () => {
      await migrate();
      const payloads = {
        cardHome,
        unbilled: { details: details.unbilled },
        bills: [{ billYear: 2027, billMonth: 5, details: details.billed }],
      };
      const expected = [
        ["hncb:card:tx:v2:1111:2026-01-05:77:1", "更早的備註"],
        ["hncb:card:tx:v3:1111:2027-05-02:100:bill:2027-05:0", null],
        ["hncb:card:tx:v3:1111:2027-05-02:100:bill:2027-05:1", null],
        ["hncb:card:tx:v3:1111:2027-05-03:252.5:bill:2027-05:0", "已出帳備註"],
        ["hncb:card:tx:v3:2222:2027-05-18:300:unbilled:0", "未出帳備註"],
        ["hncb:card:tx:v3:2222:2027-05-18:300:unbilled:0:credit", null],
        ["hncb:card:tx:v3:2222:2027-05-18:300:unbilled:1", null],
      ];
      // 帳單查詢失敗時先保留舊列，恢復後才合併；重複同步維持不變。
      await sync({ ...payloads, bills: [] }, "2027-05-22T04:00:00Z");
      expect(await transactions()).toHaveLength(7);
      for (const at of ["2027-05-23T04:00:00Z", "2027-05-24T04:00:00Z"]) {
        await sync(payloads, at);
        expect(
          (await transactions()).map((row) => [row.sourceId, row.note]),
        ).toEqual(expected);
      }
      const billed = "hncb:card:tx:v3:1111:2027-05-03:252.5:bill:2027-05:0";
      const unbilled = "hncb:card:tx:v3:2222:2027-05-18:300:unbilled";
      expect(await settings()).toEqual({
        invoices: [
          { invoice: "inv-billed", tx: billed },
          { invoice: "inv-unbilled", tx: `${unbilled}:1` },
        ],
        categories: [{ tx: billed }, { tx: `${unbilled}:0` }],
        plan: [{ account: MAIN, tx: `${unbilled}:0` }],
      });
      await intact();
    });

    it("升級到第一次同步之間結帳，未出帳的舊交易仍接到帳單", async () => {
      await migrate();
      await sync(
        {
          cardHome,
          unbilled: { noBill: true },
          bills: [
            { billYear: 2027, billMonth: 6, details: details.unbilled },
            { billYear: 2027, billMonth: 5, details: details.billed },
          ],
        },
        "2027-06-25T04:00:00Z",
      );
      const rows = await transactions();
      expect(rows).toHaveLength(7);
      expect(rows.filter((row) => row.sourceId.includes("unbilled"))).toEqual(
        [],
      );
      expect(rows.map((row) => row.note).filter(Boolean)).toEqual([
        "更早的備註",
        "已出帳備註",
        "未出帳備註",
      ]);
      await intact();
    });
  });
});
