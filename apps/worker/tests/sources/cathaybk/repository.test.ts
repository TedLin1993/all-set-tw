import { appendCathayDepositTransactions } from "../../../src/sources/cathaybk/connector";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import {
  bankAccountRecord,
  bankTransactionRecord,
  creditCardBillRecord,
} from "../../../src/features/sync/record-mapper";
import { persistStagedSyncWrite } from "../../../src/features/sync/persistence";
import {
  prepareCathayDeposits,
  reconcileCathayUnpaidCurrentBillStatements,
} from "../../../src/sources/cathaybk/repository";

let harness: Awaited<ReturnType<typeof createTestD1>>;

async function insertBill(
  id: string,
  connectorId: string,
  isPaid: number,
  billingPeriod: string,
  rawPayload: string,
) {
  await harness.binding
    .prepare(
      `INSERT INTO credit_card_bills
       (id, connector_id, account_id, source_id, billing_period, is_paid, currency, created_at, updated_at, raw_payload)
       VALUES (?, ?, ?, ?, ?, ?, 'TWD', ?, ?, ?)`,
    )
    .bind(
      id,
      connectorId,
      "account-1",
      `card:bill:${id}`,
      billingPeriod,
      isPaid,
      "2026-10-01",
      "2026-10-01",
      rawPayload,
    )
    .run();
}

beforeEach(async () => {
  harness = await createTestD1();
  await harness.binding
    .prepare(
      `INSERT INTO bank_accounts
       (id, connector_id, source_id, currency, created_at, updated_at)
       VALUES ('account-1', 'cathaybk', 'card:1', 'TWD', '2026-10-01', '2026-10-01')`,
    )
    .run();
});

afterEach(async () => {
  await harness?.mf.dispose();
});

describe("Cathay unpaid current bill reconciliation", () => {
  it("repairs only explicitly selected paid Cathay statements", async () => {
    await insertBill(
      "current",
      "cathaybk",
      1,
      "2026-09",
      '{"source":"C_BILL_Q_RecentBillInfo"}',
    );
    await insertBill(
      "already-unpaid",
      "cathaybk",
      0,
      "2026-08",
      '{"source":"C_BILL_Q_RecentBillInfo"}',
    );
    await insertBill(
      "history",
      "cathaybk",
      1,
      "2026-07",
      '{"source":"history"}',
    );
    await insertBill(
      "other-connector",
      "esun",
      1,
      "2026-06",
      '{"source":"C_BILL_Q_RecentBillInfo"}',
    );
    await insertBill(
      "not-listed",
      "cathaybk",
      1,
      "2026-05",
      '{"source":"C_BILL_Q_RecentBillInfo"}',
    );

    const statements = reconcileCathayUnpaidCurrentBillStatements(
      harness.binding,
      ["current", "already-unpaid", "other-connector"],
    );
    await harness.binding.batch(statements);

    const rows = await harness.binding
      .prepare(
        "SELECT id, connector_id, is_paid FROM credit_card_bills ORDER BY id",
      )
      .all<{ id: string; connector_id: string; is_paid: number }>();
    expect(rows.results).toEqual([
      { id: "already-unpaid", connector_id: "cathaybk", is_paid: 0 },
      { id: "current", connector_id: "cathaybk", is_paid: 0 },
      { id: "history", connector_id: "cathaybk", is_paid: 1 },
      { id: "not-listed", connector_id: "cathaybk", is_paid: 1 },
      { id: "other-connector", connector_id: "esun", is_paid: 1 },
    ]);
  });

  it("does not issue an update for an empty bill list", async () => {
    await insertBill(
      "paid",
      "cathaybk",
      1,
      "2026-09",
      '{"source":"C_BILL_Q_RecentBillInfo"}',
    );
    expect(
      reconcileCathayUnpaidCurrentBillStatements(harness.binding, []),
    ).toEqual([]);
    expect(
      await harness.binding
        .prepare("SELECT is_paid FROM credit_card_bills WHERE id = 'paid'")
        .first("is_paid"),
    ).toBe(1);
  });

  it("preserves missing fields after recording explicit zero and false values", async () => {
    const accountRecord = bankAccountRecord(
      "cathaybk",
      {
        sourceId: "card:2",
        institutionName: "國泰世華銀行",
        accountName: "信用卡",
        accountType: "credit",
        currency: "TWD",
        raw: {},
      },
      "2026-10-01",
    );
    await persistStagedSyncWrite(harness.binding, { records: [accountRecord] });

    const first = creditCardBillRecord(
      "cathaybk",
      {
        accountId: "card:2",
        sourceId: "card:1:bill:2026-09",
        billingPeriod: "2026-09",
        statementAmount: 0,
        minimumPayment: 0,
        paidAmount: 0,
        isPaid: false,
        currency: "TWD",
      },
      "2026-10-01",
    );
    await persistStagedSyncWrite(harness.binding, { records: [first] });

    const second = creditCardBillRecord(
      "cathaybk",
      {
        accountId: "card:2",
        sourceId: "card:1:bill:2026-09",
        billingPeriod: "2026-09",
        currency: "TWD",
      },
      "2026-10-02",
    );
    await persistStagedSyncWrite(harness.binding, { records: [second] });

    expect(
      await harness.binding
        .prepare(
          "SELECT statement_amount, minimum_payment, paid_amount, is_paid FROM credit_card_bills",
        )
        .first(),
    ).toEqual({
      statement_amount: 0,
      minimum_payment: 0,
      paid_amount: 0,
      is_paid: 0,
    });
  });
});

it("合併跨批次的存款補位差異，保留備註、不同時間與同日多筆交易", async () => {
  const db = harness.binding;
  const add = (
    id: string,
    spaces: number,
    day: string,
    occurrence = 1,
    time = "09:00:00",
  ) =>
    db
      .prepare(
        `INSERT INTO bank_transactions
      (id,connector_id,account_id,source_id,posted_date,authorized_at,amount,currency,created_at,updated_at)
      VALUES (?, 'cathaybk','account-1',?,'2026-01-01',?,100,'TWD',?,?)`,
      )
      .bind(
        id,
        `2026-01-01T09:00:00Z:bank:cathaybk:test:100:轉帳${" ".repeat(spaces)}配息:${occurrence}`,
        `2026-01-01T${time}Z`,
        day,
        day,
      );
  const repair = async (incoming: string[] = []) =>
    (
      await prepareCathayDeposits(
        db,
        incoming.map((sourceId) => ({
          sourceId,
          accountId: "bank:cathaybk:test",
          amount: 100,
          currency: "TWD",
        })),
      )
    ).statements;
  const incoming = "2026-01-01T09:00:00Z:bank:cathaybk:test:100:轉帳 配息:1";
  await add("long", 9, "2026-01-02").run();
  expect(await repair()).toEqual([]);
  expect((await repair([incoming])).length).toBeGreaterThan(0);
  await db.batch([
    add("short", 3, "2026-02-02"),
    add("middle", 5, "2026-01-15"),
    add("other-time", 3, "2026-02-02", 2, "12:00:00"),
    add("second", 9, "2026-01-02", 2),
    add("same-a", 9, "2026-01-02", 3),
    add("same-b", 3, "2026-01-02", 3),
    db.prepare(`INSERT INTO bank_transaction_preferences (transaction_id,note,created_at,updated_at)
      VALUES ('short','保留備註','2026-02-03','2026-02-03')`),
  ]);
  await db.batch(await repair());
  expect(
    await db
      .prepare("SELECT transaction_id FROM bank_transaction_preferences")
      .first("transaction_id"),
  ).toBe("long");
  await db.batch([
    add("canonical", 1, "2026-03-02"),
    ...(await repair([incoming])),
  ]);
  expect(
    (
      await db
        .prepare(
          `SELECT t.id,p.note FROM bank_transactions t
    LEFT JOIN bank_transaction_preferences p ON p.transaction_id=t.id ORDER BY t.id`,
        )
        .all()
    ).results,
  ).toEqual([
    { id: "canonical", note: "保留備註" },
    { id: "other-time", note: null },
    { id: "same-a", note: null },
    { id: "same-b", note: null },
    { id: "second", note: null },
  ]);
});

it("寫入前保留同批長短摘要各自的交易與備註，回溯外僅有日期不合併", async () => {
  const db = harness.binding;
  const accountId = "bank:cathaybk:test";
  const descriptions = ["轉帳     配息", "轉帳 配息"];
  const rows: Parameters<typeof appendCathayDepositTransactions>[0] = [];
  appendCathayDepositTransactions(
    rows,
    descriptions.map((description) => ({
      accountDate: "2026-01-01",
      incomeAmt: 100,
      description,
    })),
    accountId,
    "TWD",
  );
  const now = "2026-01-02";
  const account = bankAccountRecord(
    "cathaybk",
    { sourceId: accountId, currency: "TWD", accountType: "savings" },
    now,
  );
  const legacy = rows.map((row) =>
    bankTransactionRecord(
      "cathaybk",
      {
        ...row,
        sourceId: [
          row.postedDate,
          accountId,
          row.amount,
          row.description,
          1,
        ].join(":"),
      },
      now,
    ),
  );
  await persistStagedSyncWrite(db, { records: [account, ...legacy] });
  await db
    .prepare(
      "INSERT INTO bank_transaction_preferences (transaction_id,note,created_at,updated_at) VALUES (?, 'B', ?, ?)",
    )
    .bind(legacy[1].recordKey, now, now)
    .run();
  const check = async () =>
    expect(
      (
        await db
          .prepare(
            "SELECT t.id,description,note FROM bank_transactions t LEFT JOIN bank_transaction_preferences p ON t.id=p.transaction_id ORDER BY description",
          )
          .all()
      ).results,
    ).toEqual(
      descriptions.map((description, i) => ({
        id: legacy[i].recordKey,
        description,
        note: i ? "B" : null,
      })),
    );
  const { transactions, statements } = await prepareCathayDeposits(db, rows);
  await persistStagedSyncWrite(db, {
    records: transactions.map((t) =>
      bankTransactionRecord("cathaybk", t, "2026-02-01"),
    ),
    afterPromoteStatements: statements,
  });
  await check();
  await db
    .prepare("UPDATE bank_transactions SET created_at='2026-01-03' WHERE id=?")
    .bind(legacy[1].recordKey)
    .run();
  const history = await prepareCathayDeposits(db, []);
  if (history.statements.length) await db.batch(history.statements);
  await check();
});
