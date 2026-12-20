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

describe("國泰存款補位變動", () => {
  const accountId = "bank:cathaybk:test";
  function deposits(widths: number[], timed = false) {
    const rows: Parameters<typeof appendCathayDepositTransactions>[0] = [];
    appendCathayDepositTransactions(
      rows,
      widths.map((width) => ({
        txnDateTime: timed ? "2026-01-01T09:00:00Z" : "2026-01-01",
        incomeAmt: 100,
        description: "轉帳" + " ".repeat(width) + "配息",
      })),
      accountId,
      "TWD",
    );
    return rows;
  }

  async function write(
    rows: ReturnType<typeof deposits>,
    day: number,
    legacy = false,
  ) {
    const db = harness.binding;
    const now = new Date(Date.UTC(2026, 0, day)).toISOString();
    const { transactions, statements } = legacy
      ? {
          transactions: rows.map((row) => ({
            ...row,
            sourceId: [
              row.postedDate,
              accountId,
              row.amount,
              row.description,
              1,
            ].join(":"),
          })),
          statements: [],
        }
      : await prepareCathayDeposits(db, rows);
    const records = transactions.map((tx) =>
      bankTransactionRecord("cathaybk", tx, now),
    );
    await persistStagedSyncWrite(db, {
      records: [
        bankAccountRecord(
          "cathaybk",
          { sourceId: accountId, currency: "TWD", accountType: "savings" },
          now,
        ),
        ...records,
      ],
      afterPromoteStatements: statements,
    });
    return records.map((row) => row.recordKey);
  }
  async function saved() {
    return (
      await harness.binding
        .prepare(
          `
      SELECT t.id, description, note FROM bank_transactions t
      LEFT JOIN bank_transaction_preferences p ON t.id=p.transaction_id
      ORDER BY description`,
        )
        .all()
    ).results;
  }
  async function note(id: string) {
    await harness.binding
      .prepare(
        `INSERT INTO bank_transaction_preferences (transaction_id,note,created_at,updated_at)
      VALUES (?, '保留備註', '2026-01-02','2026-01-02')`,
      )
      .bind(id)
      .run();
  }

  it("單筆舊交易在補位縮短後只保留一筆，後續同步沿用同一 ID", async () => {
    const [old] = await write(deposits([7]), 1, true);
    await note(old);
    const [target] = await write(deposits([3]), 2);
    expect(await write(deposits([7]), 3)).toEqual([target]);
    expect(await saved()).toEqual([
      {
        id: target,
        description: deposits([7])[0].description,
        note: "保留備註",
      },
    ]);
  });

  it("僅本次唯一回傳時，將只有日期的舊列與備註移到既有正規化列", async () => {
    const [old] = await write(deposits([7]), 1, true);
    await note(old);
    const [target] = await write(deposits([1]), 2, true);
    await write([], 3);
    expect(await saved()).toHaveLength(2);
    const current = deposits([3]);
    await write(current, 4);
    expect(await saved()).toEqual([
      { id: target, description: current[0].description, note: "保留備註" },
    ]);
  });

  it("本次唯一明細有精確時間時分輪合併三個舊版本", async () => {
    const [old] = await write(deposits([9], true), 1, true);
    await note(old);
    await write(deposits([5], true), 2, true);
    await write(deposits([3], true), 3, true);
    await write([], 4);
    expect(await saved()).toHaveLength(3);
    const current = deposits([3], true);
    const [target] = await write(current, 5);
    expect(await saved()).toEqual([
      { id: target, description: current[0].description, note: "保留備註" },
    ]);
  });

  it("同批兩種摘要保留各自的 ID 與備註，不因回溯期結束合併", async () => {
    const rows = deposits([7, 1], true);
    const [a] = await write([rows[0]], 1, true);
    const [b] = await write([rows[1]], 2, true);
    await note(b);
    expect(await write(rows, 3)).toEqual([a, b]);
    await write(deposits([2]), 4);
    expect(
      (await saved()).filter((row) => row.id === a || row.id === b),
    ).toEqual([
      { id: a, description: rows[0].description, note: null },
      { id: b, description: rows[1].description, note: "保留備註" },
    ]);
  });

  it("同批十筆重送不按文字順序重排交易 ID", async () => {
    const rows = deposits(Array(10).fill(3));
    const ids = await write(rows, 1);
    expect(await write(rows, 2)).toEqual(ids);
    expect(await saved()).toHaveLength(10);
  });

  it("同批新交易與補位改變的舊交易均寫入，不以舊列數量略過明細", async () => {
    await write(deposits([7]), 1, true);
    const rows = deposits([5, 3]);
    const ids = await write(rows, 2);
    expect(await write(rows, 3)).toEqual(ids);
    expect((await saved()).map((row) => row.description)).toEqual(
      deposits([7, 5, 3]).map((row) => row.description),
    );
  });
});
