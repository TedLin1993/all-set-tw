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
        .bind("hncb:credit:hncb:7103", "credit:hncb:7103", now, now),
      db
        .prepare(
          `INSERT INTO bank_accounts
            (id, connector_id, source_id, institution_name, account_name,
             account_type, currency, created_at, updated_at)
           VALUES (?, 'hncb', ?, '華南銀行', '華南信用卡', 'credit', 'TWD', ?, ?)`,
        )
        .bind("hncb:credit:hncb:6106", "credit:hncb:6106", now, now),
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at, amount,
             currency, description, created_at, updated_at, status)
           VALUES ('tx-old', 'hncb', 'hncb:credit:hncb:7103',
             'hncb:card:tx:v2:7103:2026-09-07:-100:0', '2026-09-07', -100,
             'TWD', '舊卡消費', ?, ?, 'posted')`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO credit_card_bills
            (id, connector_id, account_id, source_id, billing_period,
             statement_amount, currency, created_at, updated_at)
           VALUES ('bill-old', 'hncb', 'hncb:credit:hncb:7103',
             'hncb:card:bill:2026-09', '2026-09', 100, 'TWD', ?, ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO bank_balance_snapshots
            (id, connector_id, account_id, source_id, balance, currency,
             as_of_at, created_at, updated_at)
           VALUES ('snap-new', 'hncb', 'hncb:credit:hncb:6106',
             'snapshot:hncb:credit:6106', -200, 'TWD', ?, ?, ?)`,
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
      // 舊網銀 v2（銀行列號 2）與 App API v3（序號 0）同一筆消費。
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at, amount,
             currency, description, card_last4, created_at, updated_at, status)
           VALUES ('tx-legacy', 'hncb', 'hncb:credit:hncb:7103',
             'hncb:card:tx:v2:7103:2026-09-08:1500:2', '2026-09-08', -1500,
             'TWD', '商店甲', '7103', ?, ?, 'posted')`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO bank_transactions
            (id, connector_id, account_id, source_id, authorized_at, amount,
             currency, description, card_last4, created_at, updated_at, status)
           VALUES ('tx-current', 'hncb', 'hncb:credit:hncb:main',
             'hncb:card:tx:v3:7103:2026-09-08:1500:0', '2026-09-08', -1500,
             'TWD', '商店甲', '7103', ?, ?, 'posted')`,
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
           VALUES ('rep-1', 'hncb:credit:hncb:7103', 1)`,
      ),
      db.prepare(
        `INSERT INTO manual_recurring_expenses
            (id, account_id, name, kind, amount, currency, interval_months,
             next_date)
           VALUES ('mre-1', 'hncb:credit:hncb:7103', '月費', 'subscription',
             100, 'TWD', 1, '2026-10-01')`,
      ),
    ]);

    await db.batch(reconcileHncbCreditAccountStatements(db));
    // 冪等：再跑一次不應出錯或重建舊帳戶。
    await db.batch(reconcileHncbCreditAccountStatements(db));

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
        card_last4: "7103",
      },
      {
        id: "tx-old",
        account_id: "hncb:credit:hncb:main",
        card_last4: "7103",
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
