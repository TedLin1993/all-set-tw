import { prepareCtbcAuthorizationWrite } from "../../../src/sources/ctbc/authorizations";
import { bankTransactionRecord } from "../../../src/features/sync/record-mapper";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestD1, legacyCardMigration } from "../../helpers/d1";

describe("legacy transaction merges on D1", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;
  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
  }, 60_000);
  afterAll(async () => {
    await harness?.mf.dispose();
  });
  beforeEach(async () => {
    await db.batch(
      [
        "manual_recurring_expenses",
        "invoice_transaction_preferences",
        "bank_transaction_preferences",
        "classification_overrides",
        "bank_transactions",
        "invoices",
        "bank_accounts",
      ].map((t) => db.prepare(`DELETE FROM ${t}`)),
    );
  });
  async function transaction(
    id: string,
    source: string,
    connector = "sinopac",
  ) {
    await db
      .prepare(
        "INSERT INTO bank_transactions (id, connector_id, account_id, source_id, amount, posted_date, authorized_at, created_at, updated_at, description, card_last4) VALUES (?, ?, 'account', ?, 100, '2026-09-13', '2026-09-13', ?, ?, '測試商店', '1234')",
      )
      .bind(id, connector, source, id, id)
      .run();
  }
  async function invoice(
    id: string,
    target: string | null,
    decision = "linked",
  ) {
    await db.batch([
      db
        .prepare(
          "INSERT INTO invoices (id, connector_id, source_id, invoice_date, amount, created_at, updated_at) VALUES (?, 'einvoice', ?, '2026-09-13', 100, 't', 't')",
        )
        .bind(id, id),
      db
        .prepare(
          "INSERT INTO invoice_transaction_preferences VALUES (?, ?, ?, 'created', 'updated')",
        )
        .bind(id, target, decision),
    ]);
  }
  async function fixture(
    connector = "sinopac",
    oldSource = "sinopac:card:tx:1",
    newSource = "sinopac:card:tx:v2:TWD:2026-09-13:100:1234:1",
  ) {
    await db
      .prepare(
        "INSERT INTO bank_accounts (id, connector_id, source_id, created_at, updated_at) VALUES ('account', ?, 'account', 't', 't')",
      )
      .bind(connector)
      .run();
    await transaction("old", oldSource, connector);
    await transaction("new", newSource, connector);
    await invoice("invoice", "old");
    await db.batch([
      db.prepare(
        "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES ('old', 1, 'created', 'updated')",
      ),
      db.prepare(
        "INSERT INTO classification_overrides VALUES ('category', 'bank_transaction', 'old', 'shopping', 'created', 'updated')",
      ),
      db.prepare(
        "UPDATE bank_transaction_preferences SET note = '已還100' WHERE transaction_id = 'old'",
      ),
    ]);
  }
  async function snapshot() {
    const tables = [
      "bank_transactions",
      "invoice_transaction_preferences",
      "bank_transaction_preferences",
      "classification_overrides",
    ];
    return Promise.all(
      tables.map(
        async (t) =>
          (await db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()).results,
      ),
    );
  }
  it.each(["舊同步識別碼", "雙雜湊", "參考號不同"])(
    "中信舊帳單配對：%s",
    async (scenario) => {
      const legacy = "ctbc:card:tx:legacy:1";
      const current = "ctbc:card:tx:statement:1";
      const auth = "ctbc:card:tx:auth:1";
      const byId = scenario === "舊同步識別碼";
      await fixture("ctbc", byId ? current : legacy, auth);
      const bill = {
        legacySourceId: legacy,
        syncSourceId: current,
        cardLast4: "1234",
        authorizationHash: "a".repeat(64),
        referenceHash: "b".repeat(64),
      };
      const original = {
        ...(!byId
          ? {
              ...bill,
              referenceHash:
                scenario === "參考號不同" ? "c".repeat(64) : bill.referenceHash,
            }
          : {}),
        authorizationMatched: true,
        cardLast4: "1234",
        syncSourceId: byId ? legacy : auth,
      };
      const time = "2026-09-13T09:12+08:00";
      await db.batch([
        db
          .prepare(
            "UPDATE bank_transactions SET description = '測試商店', card_name = '測試卡', card_last4 = '1234', raw_payload = ? WHERE id = 'old'",
          )
          .bind(JSON.stringify(bill)),
        db
          .prepare(
            "UPDATE bank_transactions SET description = '測試商店', authorized_at = ?, raw_payload = ? WHERE id = 'new'",
          )
          .bind(time, JSON.stringify(original)),
      ]);
      const before = await snapshot();
      await db.batch(legacyCardMigration(db));
      if (scenario === "參考號不同") {
        expect(await snapshot()).toEqual(before);
        return;
      }
      expect(
        (
          await db
            .prepare(
              "SELECT id, authorized_at, card_name, raw_payload ->> '$.syncSourceId' AS synced FROM bank_transactions",
            )
            .all()
        ).results,
      ).toEqual([
        {
          id: "new",
          authorized_at: time,
          card_name: "測試卡",
          synced: current,
        },
      ]);
      const after = await snapshot();
      await db.batch(legacyCardMigration(db));
      expect(await snapshot()).toEqual(after);
      const record = bankTransactionRecord(
        "ctbc",
        {
          accountId: "account",
          sourceId: current,
          amount: 100,
          currency: "TWD",
          description: "測試商店",
          status: "posted",
          authorizedAt: "2026-09-13",
          postedDate: "2026-09-13",
          raw: bill,
          cardLast4: "1234",
          cardName: "測試卡",
        },
        "t",
      );
      record.payload.account_id = "account";
      const written = await persistStagedSyncWrite(
        db,
        await prepareCtbcAuthorizationWrite(db, [record]),
      );
      expect(written.bankTransactions).toBe(0);
      expect(
        await db
          .prepare("SELECT count(*) AS n FROM bank_transactions")
          .first("n"),
      ).toBe(1);
    },
  );
  it.each([
    ["esun", "card:已入帳:1", "card:1"],
    [
      "sinopac",
      "sinopac:card:tx:1",
      "sinopac:card:tx:v2:TWD:2026-09-13:100:1234:1",
    ],
    ["hncb", "hncb:card:tx:1", "hncb:card:tx:v2:1"],
  ] as const)(
    "moves %s references and preferences before deleting the old transaction",
    async (connector, oldSource, newSource) => {
      await fixture(connector, oldSource, newSource);
      await invoice("separate", null, "separate");
      await invoice("separate-with-reference", "old", "separate");
      await transaction("peer", "unrelated", connector);
      await db
        .prepare(
          "UPDATE bank_transactions SET matched_transaction_id = 'old', transfer_peer_id = 'old' WHERE id = 'peer'",
        )
        .run();
      await db
        .prepare(
          "INSERT INTO bank_transaction_preferences (transaction_id, note, created_at, updated_at) VALUES ('new', '已還1000', 'created', 'later')",
        )
        .run();
      await db.batch(legacyCardMigration(db));
      expect(
        await db
          .prepare("SELECT id FROM bank_transactions WHERE id = 'old'")
          .first(),
      ).toBeNull();
      expect(
        await db
          .prepare(
            "SELECT * FROM invoice_transaction_preferences WHERE invoice_id = 'invoice'",
          )
          .first(),
      ).toEqual({
        invoice_id: "invoice",
        transaction_id: "new",
        decision: "linked",
        created_at: "created",
        updated_at: "updated",
      });
      expect(
        await db
          .prepare(
            "SELECT transaction_id, decision FROM invoice_transaction_preferences WHERE invoice_id = 'separate'",
          )
          .first(),
      ).toEqual({ transaction_id: null, decision: "separate" });
      expect(
        await db
          .prepare(
            "SELECT transaction_id, decision FROM invoice_transaction_preferences WHERE invoice_id = 'separate-with-reference'",
          )
          .first(),
      ).toEqual({ transaction_id: "new", decision: "separate" });
      // 只有備註的列沒有計算選擇，不阻擋合併並補上舊交易的排除設定；
      // 備註以完整內容比對，一段是另一段的子字串時也都保留。
      expect(
        await db.prepare("SELECT * FROM bank_transaction_preferences").first(),
      ).toEqual({
        transaction_id: "new",
        excluded_from_calculation: 1,
        created_at: "created",
        updated_at: "updated",
        note: "已還1000\n已還100",
      });
      expect(
        await db
          .prepare(
            "SELECT target_id, category_id, created_at, updated_at FROM classification_overrides",
          )
          .first(),
      ).toEqual({
        target_id: "new",
        category_id: "shopping",
        created_at: "created",
        updated_at: "updated",
      });
      expect(
        await db
          .prepare(
            "SELECT matched_transaction_id, transfer_peer_id FROM bank_transactions WHERE id = 'peer'",
          )
          .first(),
      ).toEqual({ matched_transaction_id: "new", transfer_peer_id: "new" });
      const after = await snapshot();
      await db.batch(legacyCardMigration(db));
      expect(await snapshot()).toEqual(after);
      expect(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
      ).toEqual([]);
    },
  );
  it.each(["sinopac", "hncb"])(
    "%s 不跨卡、不混用消費日與入帳日，且保留同批交易",
    async (connector) => {
      await fixture(
        connector,
        connector + ":card:tx:1",
        connector === "sinopac"
          ? "sinopac:card:tx:v2:TWD:2026-09-13:100:2222:1"
          : "hncb:card:tx:v2:2222:2026-09-13:100:1",
      );
      const field = connector === "sinopac" ? "CardLast4" : "extraCardLast4";
      const raw = (card: string) => JSON.stringify({ [field]: card });
      await db
        .prepare(
          "UPDATE bank_transactions SET card_last4 = NULL, raw_payload = CASE id WHEN 'old' THEN ? ELSE ? END",
        )
        .bind(raw("1111"), raw("2222"))
        .run();
      const unchanged = async () => {
        const before = await snapshot();
        await db.batch(legacyCardMigration(db));
        expect(await snapshot()).toEqual(before);
      };
      await unchanged();
      await db
        .prepare(
          "UPDATE bank_transactions SET card_last4 = '2222' WHERE id = 'old'",
        )
        .run();
      await unchanged();
      await db
        .prepare(
          "UPDATE bank_transactions SET card_last4 = NULL, raw_payload = NULL WHERE id = 'old'",
        )
        .run();
      await unchanged();
      await db
        .prepare(
          "UPDATE bank_transactions SET raw_payload = ?, authorized_at = '2026-09-12' WHERE id = 'old'",
        )
        .bind(raw("2222"))
        .run();
      await unchanged();
      await db
        .prepare(
          "UPDATE bank_transactions SET authorized_at = posted_date, created_at = 'new' WHERE id = 'old'",
        )
        .run();
      await unchanged();
      await db
        .prepare(
          "UPDATE bank_transactions SET created_at = 'old' WHERE id = 'old'",
        )
        .run();
      await db.batch(legacyCardMigration(db));
      expect(
        await db
          .prepare("SELECT id FROM bank_transactions")
          .all()
          .then((r) => r.results),
      ).toEqual([{ id: "new" }]);
    },
  );
  it.each(["one-to-many", "many-to-one", "invoice", "calculation", "category"])(
    "preserves both transactions and decisions for %s ambiguity or conflict",
    async (conflict) => {
      await fixture();
      if (conflict === "one-to-many")
        await transaction(
          "extra",
          "sinopac:card:tx:v2:TWD:2026-09-13:100:1234:2",
        );
      if (conflict === "many-to-one")
        await transaction("extra", "sinopac:card:tx:2");
      if (conflict === "invoice") await invoice("other", "new");
      if (conflict === "calculation")
        await db
          .prepare(
            "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES ('new', 0, 'other', 'other')",
          )
          .run();
      if (conflict === "category")
        await db
          .prepare(
            "INSERT INTO classification_overrides VALUES ('other', 'bank_transaction', 'new', 'food', 'other', 'other')",
          )
          .run();
      const before = await snapshot();
      await db.batch(legacyCardMigration(db));
      expect(await snapshot()).toEqual(before);
    },
  );
  it("兩份定期設定保留同一來源，不阻擋銀行交易去重", async () => {
    await fixture();
    await db
      .prepare(
        `INSERT INTO manual_recurring_expenses(id,transaction_id,name,kind,amount,interval_months,next_date)
          SELECT id,id,'測試','訂閱服務',100,1,'2026-01-01' FROM bank_transactions`,
      )
      .run();
    await db.batch(legacyCardMigration(db));
    expect(
      await db
        .prepare("SELECT count(*) FROM bank_transactions")
        .first("count(*)"),
    ).toBe(1);
    expect(
      (
        await db
          .prepare(
            "SELECT id,transaction_id FROM manual_recurring_expenses ORDER BY id",
          )
          .all()
      ).results,
    ).toEqual([
      { id: "new", transaction_id: "new" },
      { id: "old", transaction_id: "new" },
    ]);
  });
  it("rolls back all moves when a later statement fails", async () => {
    await fixture();
    const before = await snapshot();
    await expect(
      db.batch([
        ...legacyCardMigration(db),
        db.prepare(
          "INSERT INTO bank_transaction_preferences (transaction_id, excluded_from_calculation, created_at, updated_at) VALUES ('missing', 0, 't', 't')",
        ),
      ]),
    ).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });
});
