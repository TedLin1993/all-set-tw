import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { reconcileHncbCreditAccountStatements } from "../../../src/sources/hncb/repository";

describe("華南信用卡歸戶收斂", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    const created = await createTestD1();
    db = created.binding;
    dispose = () => created.mf.dispose();
  });

  afterAll(async () => {
    await dispose();
  });

  it("舊末四碼帳戶合併至 credit:hncb:main，交易保留 card_last4", async () => {
    const now = "2026-12-29T00:00:00Z";
    await db.batch([
      db
        .prepare(
          `INSERT INTO bank_accounts
            (id, connector_id, source_id, institution_name, account_name,
             account_type, currency, created_at, updated_at)
           VALUES (?, 'hncb', ?, '華南銀行', '華南信用卡', 'credit', 'TWD', ?, ?)`,
        )
        .bind("hncb:credit:hncb:4242", "credit:hncb:4242", now, now),
      db
        .prepare(
          `INSERT INTO bank_accounts
            (id, connector_id, source_id, institution_name, account_name,
             account_type, currency, created_at, updated_at)
           VALUES (?, 'hncb', ?, '華南銀行', '華南信用卡', 'credit', 'TWD', ?, ?)`,
        )
        .bind("hncb:credit:hncb:0000", "credit:hncb:0000", now, now),
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at, amount,
             currency, description, created_at, updated_at, status)
           VALUES ('tx-old', 'hncb', 'hncb:credit:hncb:4242',
             'hncb:card:tx:v2:4242:2026-09-07:-100:0', '2026-09-07', -100,
             'TWD', '舊卡消費', ?, ?, 'posted')`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO credit_card_bills
            (id, connector_id, account_id, source_id, billing_period,
             statement_amount, currency, created_at, updated_at)
           VALUES ('bill-old', 'hncb', 'hncb:credit:hncb:4242',
             'hncb:card:bill:2026-09', '2026-09', 100, 'TWD', ?, ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO bank_balance_snapshots
            (id, connector_id, account_id, source_id, balance, currency,
             as_of_at, created_at, updated_at)
           VALUES ('snap-new', 'hncb', 'hncb:credit:hncb:0000',
             'snapshot:hncb:credit:0000', -200, 'TWD', ?, ?, ?)`,
        )
        .bind(now, now, now),
    ]);

    await db.batch([
      db
        .prepare(
          `INSERT INTO bank_accounts
            (id, connector_id, source_id, institution_name, account_name,
             account_type, currency, created_at, updated_at)
           VALUES ('hncb:credit:hncb:main', 'hncb', 'credit:hncb:main',
             '華南銀行', '華南信用卡', 'credit', 'TWD', ?, ?)`,
        )
        .bind(now, now),
      // 舊網銀 v2（銀行列號 2）與 App API v3（帳單期別段、序號 0）同一筆消費。
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at, amount,
             currency, description, card_last4, created_at, updated_at, status)
           VALUES ('tx-legacy', 'hncb', 'hncb:credit:hncb:4242',
             'hncb:card:tx:v2:4242:2026-09-08:1500:2', '2026-09-08', -1500,
             'TWD', '商店甲', '4242', ?, ?, 'posted')`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at, amount,
             currency, description, card_last4, created_at, updated_at, status)
           VALUES ('tx-current', 'hncb', 'hncb:credit:hncb:main',
             'hncb:card:tx:v3:4242:2026-09-08:1500:bill:2026-09:0', '2026-09-08', -1500,
             'TWD', '商店甲', '4242', ?, ?, 'posted')`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO bank_transaction_preferences
            (transaction_id, excluded_from_calculation, note, created_at, updated_at)
           VALUES ('tx-legacy', 1, '舊偏好', ?, ?)`,
        )
        .bind(now, now),
      db.prepare(
        `INSERT INTO recurring_expense_preferences
            (series_key, account_id, excluded)
           VALUES ('rep-1', 'hncb:credit:hncb:4242', 1)`,
      ),
      db.prepare(
        `INSERT INTO manual_recurring_expenses
            (id, account_id, name, kind, amount, currency, interval_months,
             next_date)
           VALUES ('mre-1', 'hncb:credit:hncb:4242', '月費', 'subscription',
             100, 'TWD', 1, '2026-10-01')`,
      ),
    ]);

    const context = { fetchedBillPeriods: ["2026-09"] };
    await db.batch(reconcileHncbCreditAccountStatements(db, context));
    // 冪等：再跑一次不應出錯或重建舊帳戶。
    await db.batch(reconcileHncbCreditAccountStatements(db, context));

    const accounts = await db
      .prepare(
        "SELECT id, source_id FROM bank_accounts WHERE connector_id = 'hncb' AND account_type = 'credit'",
      )
      .all();
    expect(accounts.results).toEqual([
      { id: "hncb:credit:hncb:main", source_id: "credit:hncb:main" },
    ]);

    const transactions = await db
      .prepare(
        "SELECT id, account_id, card_last4 FROM bank_transactions WHERE connector_id = 'hncb' ORDER BY id",
      )
      .all();
    // 舊 v2 與新 v3 同一筆只保留 v3，不重複計入。
    expect(transactions.results).toEqual([
      {
        id: "tx-current",
        account_id: "hncb:credit:hncb:main",
        card_last4: "4242",
      },
      {
        id: "tx-old",
        account_id: "hncb:credit:hncb:main",
        card_last4: "4242",
      },
    ]);
    const prefs = await db
      .prepare("SELECT transaction_id, note FROM bank_transaction_preferences")
      .all();
    expect(prefs.results).toEqual([
      { transaction_id: "tx-current", note: "舊偏好" },
    ]);
    const recurring = await db
      .prepare("SELECT account_id FROM recurring_expense_preferences")
      .all();
    expect(recurring.results).toEqual([
      { account_id: "hncb:credit:hncb:main" },
    ]);
    const manual = await db
      .prepare("SELECT account_id FROM manual_recurring_expenses")
      .all();
    expect(manual.results).toEqual([{ account_id: "hncb:credit:hncb:main" }]);

    const bills = await db
      .prepare(
        "SELECT account_id, billing_period FROM credit_card_bills WHERE connector_id = 'hncb'",
      )
      .all();
    expect(bills.results).toEqual([
      { account_id: "hncb:credit:hncb:main", billing_period: "2026-09" },
    ]);

    const snapshots = await db
      .prepare(
        "SELECT account_id FROM bank_balance_snapshots WHERE connector_id = 'hncb'",
      )
      .all();
    expect(snapshots.results).toEqual([
      { account_id: "hncb:credit:hncb:main" },
    ]);

    expect(
      (await db.prepare("PRAGMA foreign_key_check").all()).results,
    ).toEqual([]);
  });
});

describe("華南舊版交易合併生命週期保護", () => {
  let db: D1Database;
  let dispose: () => Promise<void>;
  const now = "2026-12-29T00:00:00Z";

  beforeAll(async () => {
    const created = await createTestD1();
    db = created.binding;
    dispose = () => created.mf.dispose();
    await db
      .prepare(
        `INSERT INTO bank_accounts
          (id, connector_id, source_id, institution_name, account_name,
           account_type, currency, created_at, updated_at)
         VALUES ('hncb:credit:hncb:main', 'hncb', 'credit:hncb:main',
           '華南銀行', '華南信用卡', 'credit', 'TWD', ?, ?)`,
      )
      .bind(now, now)
      .run();
  });

  afterAll(async () => {
    await dispose();
  });

  const insertTx = (
    id: string,
    sourceId: string,
    day: string,
    amount: number,
    description: string,
    options: { posted?: string; unbilled?: boolean; note?: string } = {},
  ) =>
    db.batch([
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at,
             posted_date, amount, currency, description, card_last4,
             raw_payload, created_at, updated_at, status)
           VALUES (?, 'hncb', 'hncb:credit:hncb:main', ?, ?, ?, ?, 'TWD',
             ?, '4242', ?, ?, ?, 'posted')`,
        )
        .bind(
          id,
          sourceId,
          day,
          options.posted ?? day,
          amount,
          description,
          options.unbilled ? '{"unbilled":true}' : "{}",
          now,
          now,
        ),
      ...(options.note
        ? [
            db
              .prepare(
                `INSERT INTO bank_transaction_preferences
                  (transaction_id, note, created_at, updated_at)
                 VALUES (?, ?, ?, ?)`,
              )
              .bind(id, options.note, now, now),
          ]
        : []),
    ]);

  const txIds = async (day: string) =>
    (
      await db
        .prepare(
          "SELECT id FROM bank_transactions WHERE connector_id = 'hncb' AND authorized_at = ? ORDER BY id",
        )
        .bind(day)
        .all<{ id: string }>()
    ).results.map((row) => row.id);

  it("舊已出帳不合併進仍在未出帳清單的同欄位新交易", async () => {
    // 帳單查詢失效回空清單時，舊已出帳 A 與新未出帳 B 同卡同日同額
    // 同描述也可能是不同消費：生命週期狀態不同，兩筆都保留。
    await insertTx(
      "life-legacy-billed",
      "hncb:card:tx:v2:4242:2026-08-05:500:3",
      "2026-08-05",
      -500,
      "商店甲",
    );
    await insertTx(
      "life-current-unbilled",
      "hncb:card:tx:v3:4242:2026-08-05:500:unbilled:0",
      "2026-08-05",
      -500,
      "商店甲",
      { unbilled: true },
    );
    await db.batch(
      reconcileHncbCreditAccountStatements(db, {
        fetchedBillPeriods: [],
        unbilledComplete: true,
      }),
    );
    expect(await txIds("2026-08-05")).toEqual([
      "life-current-unbilled",
      "life-legacy-billed",
    ]);
  });

  it("新已出帳期別未在本次取得時保留，取得後才合併", async () => {
    await insertTx(
      "period-legacy",
      "hncb:card:tx:v2:4242:2026-07-06:600:4",
      "2026-07-06",
      -600,
      "商店乙",
      { note: "舊備註" },
    );
    await insertTx(
      "period-current",
      "hncb:card:tx:v3:4242:2026-07-06:600:bill:2026-07:0",
      "2026-07-06",
      -600,
      "商店乙",
    );
    // 本次只取得其他期別（或帳單查詢失敗）：缺乏依據，兩筆保留。
    await db.batch(
      reconcileHncbCreditAccountStatements(db, {
        fetchedBillPeriods: ["2026-08"],
        unbilledComplete: true,
      }),
    );
    expect(await txIds("2026-07-06")).toEqual([
      "period-current",
      "period-legacy",
    ]);
    await db.batch(
      reconcileHncbCreditAccountStatements(db, {
        fetchedBillPeriods: ["2026-07"],
      }),
    );
    expect(await txIds("2026-07-06")).toEqual(["period-current"]);
    const prefs = await db
      .prepare(
        "SELECT transaction_id, note FROM bank_transaction_preferences WHERE note = '舊備註'",
      )
      .all();
    expect(prefs.results).toEqual([
      { transaction_id: "period-current", note: "舊備註" },
    ]);
  });

  it("多筆群組依列號數值序配對，列號 2 在 10 之前", async () => {
    await insertTx(
      "multi-legacy-2",
      "hncb:card:tx:v2:4242:2026-06-07:700:2",
      "2026-06-07",
      -700,
      "商店丙",
      { note: "第一筆" },
    );
    await insertTx(
      "multi-legacy-10",
      "hncb:card:tx:v2:4242:2026-06-07:700:10",
      "2026-06-07",
      -700,
      "商店丙",
      { note: "第二筆" },
    );
    await insertTx(
      "multi-current-0",
      "hncb:card:tx:v3:4242:2026-06-07:700:bill:2026-06:0",
      "2026-06-07",
      -700,
      "商店丙",
    );
    await insertTx(
      "multi-current-1",
      "hncb:card:tx:v3:4242:2026-06-07:700:bill:2026-06:1",
      "2026-06-07",
      -700,
      "商店丙",
    );
    await db.batch(
      reconcileHncbCreditAccountStatements(db, {
        fetchedBillPeriods: ["2026-06"],
      }),
    );
    expect(await txIds("2026-06-07")).toEqual([
      "multi-current-0",
      "multi-current-1",
    ]);
    const prefs = await db
      .prepare(
        `SELECT transaction_id, note FROM bank_transaction_preferences
         WHERE note IN ('第一筆', '第二筆') ORDER BY note`,
      )
      .all();
    expect(prefs.results).toEqual([
      { transaction_id: "multi-current-0", note: "第一筆" },
      { transaction_id: "multi-current-1", note: "第二筆" },
    ]);
  });

  it("描述正規化（連續空白、HTML 跳脫字元）後相同才合併，筆數不等整組保留", async () => {
    await insertTx(
      "space-legacy",
      "hncb:card:tx:v2:4242:2026-05-08:800:1",
      "2026-05-08",
      -800,
      "商店 丁",
    );
    await insertTx(
      "space-current",
      "hncb:card:tx:v3:4242:2026-05-08:800:bill:2026-05:0",
      "2026-05-08",
      -800,
      "商店　  丁",
    );
    // 舊網銀由 HTML 取得名稱，保留跳脫字元；App API 為原文。
    await insertTx(
      "entity-legacy",
      "hncb:card:tx:v2:4242:2026-05-09:850:1",
      "2026-05-09",
      -850,
      "A&amp;B &lt;商店&gt; &amp;lt;",
    );
    await insertTx(
      "entity-current",
      "hncb:card:tx:v3:4242:2026-05-09:850:bill:2026-05:0",
      "2026-05-09",
      -850,
      "A&B <商店> &lt;",
    );
    // 筆數不等：舊 1 筆、新 2 筆，無法確認對應，全部保留。
    await insertTx(
      "count-legacy",
      "hncb:card:tx:v2:4242:2026-04-09:900:1",
      "2026-04-09",
      -900,
      "商店戊",
    );
    await insertTx(
      "count-current-0",
      "hncb:card:tx:v3:4242:2026-04-09:900:bill:2026-04:0",
      "2026-04-09",
      -900,
      "商店戊",
    );
    await insertTx(
      "count-current-1",
      "hncb:card:tx:v3:4242:2026-04-09:900:bill:2026-04:1",
      "2026-04-09",
      -900,
      "商店戊",
    );
    await db.batch(
      reconcileHncbCreditAccountStatements(db, {
        fetchedBillPeriods: ["2026-05", "2026-04"],
      }),
    );
    expect(await txIds("2026-05-08")).toEqual(["space-current"]);
    expect(await txIds("2026-05-09")).toEqual(["entity-current"]);
    expect(await txIds("2026-04-09")).toEqual([
      "count-current-0",
      "count-current-1",
      "count-legacy",
    ]);
  });

  it("兩側都已連結發票時整組保留，解除其一後才合併", async () => {
    // 同組兩筆消費，只有第一對的兩側都已連結發票。
    for (const index of [0, 1]) {
      await insertTx(
        `invoice-legacy-${index}`,
        `hncb:card:tx:v2:4242:2026-02-11:1100:${index + 1}`,
        "2026-02-11",
        -1100,
        "商店庚",
      );
      await insertTx(
        `invoice-current-${index}`,
        `hncb:card:tx:v3:4242:2026-02-11:1100:bill:2026-02:${index}`,
        "2026-02-11",
        -1100,
        "商店庚",
      );
    }
    for (const [invoiceId, transactionId] of [
      ["invoice-a", "invoice-legacy-0"],
      ["invoice-b", "invoice-current-0"],
    ]) {
      await db.batch([
        db
          .prepare(
            `INSERT INTO invoices
              (id, connector_id, source_id, invoice_date, amount,
               created_at, updated_at)
             VALUES (?, 'einvoice', ?, '2026-02-11', 1100, ?, ?)`,
          )
          .bind(invoiceId, invoiceId, now, now),
        db
          .prepare(
            `INSERT INTO invoice_transaction_preferences
              (invoice_id, transaction_id, decision, created_at, updated_at)
             VALUES (?, ?, 'linked', ?, ?)`,
          )
          .bind(invoiceId, transactionId, now, now),
      ]);
    }
    const reconcile = () =>
      db.batch(
        reconcileHncbCreditAccountStatements(db, {
          fetchedBillPeriods: ["2026-02"],
        }),
      );
    const links = async () =>
      (
        await db
          .prepare(
            `SELECT invoice_id, transaction_id FROM invoice_transaction_preferences
             WHERE decision = 'linked' ORDER BY invoice_id`,
          )
          .all()
      ).results;

    await reconcile();
    expect(await txIds("2026-02-11")).toEqual([
      "invoice-current-0",
      "invoice-current-1",
      "invoice-legacy-0",
      "invoice-legacy-1",
    ]);
    expect(await links()).toEqual([
      { invoice_id: "invoice-a", transaction_id: "invoice-legacy-0" },
      { invoice_id: "invoice-b", transaction_id: "invoice-current-0" },
    ]);

    await db
      .prepare(
        `UPDATE invoice_transaction_preferences
         SET decision = 'separate', transaction_id = NULL
         WHERE invoice_id = 'invoice-b'`,
      )
      .run();
    await reconcile();
    expect(await txIds("2026-02-11")).toEqual([
      "invoice-current-0",
      "invoice-current-1",
    ]);
    expect(await links()).toEqual([
      { invoice_id: "invoice-a", transaction_id: "invoice-current-0" },
    ]);
  });

  it("舊未出帳只在未出帳清單確認完整時合併進新未出帳", async () => {
    await insertTx(
      "unbilled-legacy",
      "hncb:card:tx:v2:4242:2026-03-10:1000:5",
      "2026-03-10",
      -1000,
      "商店己",
      { unbilled: true },
    );
    await insertTx(
      "unbilled-current",
      "hncb:card:tx:v3:4242:2026-03-10:1000:unbilled:0",
      "2026-03-10",
      -1000,
      "商店己",
      { unbilled: true },
    );
    await db.batch(
      reconcileHncbCreditAccountStatements(db, {
        fetchedBillPeriods: ["2026-03"],
        unbilledComplete: false,
      }),
    );
    expect(await txIds("2026-03-10")).toEqual([
      "unbilled-current",
      "unbilled-legacy",
    ]);
    await db.batch(
      reconcileHncbCreditAccountStatements(db, { unbilledComplete: true }),
    );
    expect(await txIds("2026-03-10")).toEqual(["unbilled-current"]);
  });
});
