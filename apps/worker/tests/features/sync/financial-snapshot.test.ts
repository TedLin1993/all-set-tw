import { getFinancialOverview } from "../../../src/features/mcp/service";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import {
  calculateCurrentFinancialSnapshot,
  getLatestScheduledSyncReport,
  hasCompletedFinancialBaseline,
  recoverLatestScheduledSyncSource,
} from "../../../src/features/sync/reports/repository";
import { claimCompletedDefaultScheduleBatch } from "../../../src/features/sync/scheduling/batch-repository";

describe("scheduled financial snapshot loan debt", () => {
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
    await db.batch([
      db.prepare("DELETE FROM scheduled_sync_batch_results"),
      db.prepare("DELETE FROM scheduled_sync_batches"),
      db.prepare("DELETE FROM bank_balance_snapshots"),
      db.prepare("DELETE FROM bank_accounts"),
    ]);
  });

  it("separates deposit assets, card debt, and loan debt", async () => {
    const accounts = [
      { id: "deposit", type: "checking", balance: 100_000 },
      { id: "card", type: "credit", balance: -10_000 },
      { id: "loan", type: "loan", balance: -40_000 },
    ];

    for (const account of accounts) {
      await db
        .prepare(
          `INSERT INTO bank_accounts (
             id, connector_id, source_id, account_type, currency,
             created_at, updated_at
           ) VALUES (?, 'cathaybk', ?, ?, 'TWD', '2026-10-07', '2026-10-07')`,
        )
        .bind(account.id, account.id, account.type)
        .run();
      await db
        .prepare(
          `INSERT INTO bank_balance_snapshots (
             id, connector_id, account_id, source_id, balance, currency,
             as_of_at, created_at, updated_at
           ) VALUES (?, 'cathaybk', ?, ?, ?, 'TWD', '2026-10-07T00:00:00.000Z', '2026-10-07', '2026-10-07')`,
        )
        .bind(`${account.id}:snapshot`, account.id, "current", account.balance)
        .run();
    }

    await expect(calculateCurrentFinancialSnapshot(db)).resolves.toEqual({
      assetsTwd: 100_000,
      creditCardDebtTwd: 10_000,
      loanDebtTwd: 40_000,
      missingCurrencies: [],
      debtBalancesComplete: true,
    });

    const now = new Date().toISOString();
    for (const id of ["cathaybk", "einvoice"]) {
      await db.batch([
        db
          .prepare(
            "INSERT INTO connector_settings (id,connector_id,encrypted_config,created_at,updated_at) VALUES (?,?, 'fixture',?,?)",
          )
          .bind(id, id, now, now),
        db
          .prepare(
            "INSERT OR REPLACE INTO sync_jobs (id, connector_id, scope, interval_minutes, next_run_at, created_at, updated_at) VALUES (?, ?, 'all', 1440, ?, ?, ?)",
          )
          .bind(id + ":all", id, now, now, now),
      ]);
    }
    expect(await getFinancialOverview(db)).toMatchObject({
      netWorth: 50000,
      dataQuality: {
        incomplete: true,
        sources: [
          { connectorId: "cathaybk", lastSuccessAt: null, stale: true },
        ],
      },
    });
    await db
      .prepare(
        "UPDATE sync_jobs SET last_success_at=? WHERE connector_id='cathaybk'",
      )
      .bind(now)
      .run();
    expect((await getFinancialOverview(db)).dataQuality.incomplete).toBe(false);
    for (const account of accounts.slice(1)) {
      await db
        .prepare("DELETE FROM bank_balance_snapshots WHERE id = ?")
        .bind(`${account.id}:snapshot`)
        .run();
      expect(
        (await calculateCurrentFinancialSnapshot(db)).debtBalancesComplete,
      ).toBe(false);
      await db
        .prepare(
          `INSERT INTO bank_balance_snapshots (
             id, connector_id, account_id, source_id, balance, currency,
             as_of_at, created_at, updated_at
           ) VALUES (?, 'cathaybk', ?, 'current', ?, 'TWD', '2026-10-07T00:00:00.000Z', '2026-10-07', '2026-10-07')`,
        )
        .bind(`${account.id}:snapshot`, account.id, account.balance)
        .run();
    }

    // 排程完成與手動修復皆須落盤 debt_balances_complete_after。
    await db
      .prepare("DELETE FROM bank_balance_snapshots WHERE id = 'card:snapshot'")
      .run();
    expect((await getFinancialOverview(db)).dataQuality).toMatchObject({
      incomplete: true,
      debtBalancesComplete: false,
    });
    await db.batch([
      db.prepare(
        `INSERT INTO scheduled_sync_batches (id, created_at) VALUES ('batch-1', '2026-10-07T00:00:00.000Z')`,
      ),
      db.prepare(
        `INSERT INTO scheduled_sync_batch_results
             (batch_id, job_id, connector_id, status, completed_at)
           VALUES ('batch-1', 'cathaybk:all', 'cathaybk', 'failed', '2026-10-07T00:01:00.000Z')`,
      ),
    ]);
    await db
      .prepare(
        "UPDATE sync_jobs SET last_status = 'failed', last_error_code = 'SOURCE_MAINTENANCE' WHERE id = 'cathaybk:all'",
      )
      .run();
    const outage = {
      connectorId: "cathaybk",
      status: "failed",
      errorCode: "SOURCE_MAINTENANCE",
    };
    await expect(
      claimCompletedDefaultScheduleBatch(db, "batch-1"),
    ).resolves.toEqual([outage]);
    await expect(getLatestScheduledSyncReport(db)).resolves.toMatchObject({
      sources: [outage],
    });
    await expect(
      db
        .prepare(
          "SELECT debt_balances_complete_after AS complete FROM scheduled_sync_batches WHERE id = 'batch-1'",
        )
        .first<{ complete: number | null }>(),
    ).resolves.toEqual({ complete: 0 });

    await db
      .prepare(
        `INSERT INTO bank_balance_snapshots (
           id, connector_id, account_id, source_id, balance, currency,
           as_of_at, created_at, updated_at
         ) VALUES ('card:snapshot', 'cathaybk', 'card', 'current', -10000, 'TWD', '2026-10-07T00:00:00.000Z', '2026-10-07', '2026-10-07')`,
      )
      .run();
    await expect(
      recoverLatestScheduledSyncSource(db, {
        connectorId: "cathaybk",
        batchId: "batch-1",
        newRecords: {
          invoices: 0,
          bankTransactions: 0,
          investmentTransactions: 0,
        },
      }),
    ).resolves.toBe(true);
    await expect(
      db
        .prepare(
          "SELECT debt_balances_complete_after AS complete FROM scheduled_sync_batches WHERE id = 'batch-1'",
        )
        .first<{ complete: number | null }>(),
    ).resolves.toEqual({ complete: 1 });

    await db
      .prepare("UPDATE bank_accounts SET inactive_at = ? WHERE id = 'loan'")
      .bind("2026-10-08T00:00:00.000Z")
      .run();
    await expect(calculateCurrentFinancialSnapshot(db)).resolves.toEqual({
      assetsTwd: 100_000,
      creditCardDebtTwd: 10_000,
      loanDebtTwd: 0,
      missingCurrencies: [],
      debtBalancesComplete: true,
    });
    await expect(
      db
        .prepare(
          "SELECT COUNT(*) AS snapshotCount FROM bank_balance_snapshots WHERE account_id = 'loan'",
        )
        .first<{ snapshotCount: number }>(),
    ).resolves.toEqual({ snapshotCount: 1 });
  });

  it("以台北上月最後完整快照扣除卡債與貸款，排除跨月修復與缺匯率的批次", async () => {
    const now = new Date("2026-01-31T16:00:00Z");
    for (const [id, stamp, missing, recovered] of [
      ["valid", "2026-01-31T12:00:00Z", "[]", null],
      ["legacy", "2026-01-31T12:15:00Z", "[]", null],
      ["unknown-debt", "2026-01-31T12:30:00Z", "[]", null],
      ["partial", "2026-01-31T13:00:00Z", "[]", null],
      ["missing", "2026-01-31T14:00:00Z", '["USD"]', null],
      ["repaired", "2026-01-31T15:00:00Z", "[]", now.toISOString()],
      ["next", now.toISOString(), "[]", null],
    ]) {
      await db.batch([
        db
          .prepare(
            `INSERT INTO scheduled_sync_batches
          (id, created_at, completed_at, notification_claimed_at, assets_after_twd, credit_card_debt_after_twd, loan_debt_after_twd, missing_currencies_after, debt_balances_complete_after)
          VALUES (?, ?, ?, ?, ?, 10, 20, ?, ?)`,
          )
          .bind(
            id,
            stamp,
            stamp,
            stamp,
            id === "valid" ? 130 : 300,
            missing,
            id === "legacy" ? null : id === "unknown-debt" ? 0 : 1,
          ),
        db
          .prepare(
            `INSERT INTO scheduled_sync_batch_results
          (batch_id, job_id, connector_id, status, completed_at, recovered_at)
          VALUES (?, 'job', 'cathaybk', ?, ?, ?)`,
          )
          .bind(id, id === "partial" ? "failed" : "success", stamp, recovered),
      ]);
    }
    expect(
      (await getLatestScheduledSyncReport(db, now))?.previousMonthNetWorth,
    ).toEqual({ date: "2026-01-31", amount: 100 });
    expect(
      (await getLatestScheduledSyncReport(db, new Date("2026-04-01T00:00:00Z")))
        ?.previousMonthNetWorth,
    ).toBeNull();
  });

  it("treats legacy batches with NULL loan snapshots as a completed baseline", async () => {
    const completedAt = "2026-10-07T00:00:00.000Z";
    await db
      .prepare(
        `INSERT INTO scheduled_sync_batches (
           id, schedule_key, notification_claimed_at, created_at, completed_at,
           is_baseline, assets_before_twd, credit_card_debt_before_twd,
           loan_debt_before_twd, assets_after_twd, credit_card_debt_after_twd,
           loan_debt_after_twd
         ) VALUES (?, 'default', ?, ?, ?, 0, 100, 10, NULL, 120, 15, NULL)`,
      )
      .bind("legacy", completedAt, completedAt, completedAt)
      .run();
    await db
      .prepare(
        `INSERT INTO scheduled_sync_batch_results (
           batch_id, job_id, connector_id, status, completed_at
         ) VALUES (?, ?, ?, 'success', ?)`,
      )
      .bind("legacy", "job:legacy", "cathaybk", completedAt)
      .run();

    await expect(hasCompletedFinancialBaseline(db)).resolves.toBe(true);
    await expect(getLatestScheduledSyncReport(db)).resolves.toMatchObject({
      id: "legacy",
      financialChange: {
        assets: 20,
        creditCardDebt: 5,
        loanDebt: 0,
        netWorth: 15,
      },
      financialChangeUnavailableReason: null,
    });

    await db
      .prepare(
        "UPDATE scheduled_sync_batches SET loan_debt_after_twd = 1 WHERE id = ?",
      )
      .bind("legacy")
      .run();
    await expect(getLatestScheduledSyncReport(db)).resolves.toMatchObject({
      financialChange: null,
      financialChangeUnavailableReason: "snapshot_unavailable",
    });
  });
});
