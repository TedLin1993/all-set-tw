import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createTestD1 } from "../../helpers/d1";
import {
  acquireSyncJobLock,
  renewSyncJobLock,
  releaseSyncJobLock,
  completeSyncJob,
  failSyncJob,
  nextSyncRunAt,
  findNextDueSyncJob,
  markManualSyncFailure,
} from "../../../src/db";
import * as dbApi from "../../../src/db";
import { findSyncJob } from "../../../src/features/sync/scheduling/repository";
import { getSyncJobs } from "../../../src/features/sync/scheduling/service";
import {
  claimCompletedDefaultScheduleBatch,
  ensureDefaultScheduleBatch,
  findNextDefaultScheduleBatchJob,
  findOpenDefaultScheduleBatchId,
} from "../../../src/features/sync/scheduling/batch-repository";
import { syncScheduleRoutes } from "../../../src/features/sync/scheduling/route";
import { recoverStalledSyncRuns } from "../../../src/features/sync/scheduling/recovery";
import { runSchedulerTick } from "../../../src/features/sync/scheduling/scheduler";
import {
  createSyncExecution,
  guardSyncDatabase,
  SyncLockLostError,
  SyncTimeoutError,
} from "../../../src/features/sync/execution";
import type { Env, SyncQueueMessage } from "../../../src/platform/env";
import worker from "../../../src/index";
import {
  acquireEinvoiceRunChunkLease,
  renewEinvoiceRunChunkLease,
  releaseEinvoiceRunChunkLease,
  createOrGetActiveEinvoiceRun,
  completeEinvoiceRun,
  claimEinvoiceRunSessionRefresh,
} from "../../../src/sources/einvoice/run-repository";
import {
  acquireTdccRunLease,
  renewTdccRunLease,
  releaseTdccRunLease,
  createOrGetActiveTdccRun,
  updateTdccRunState,
  finalizeTdccRun,
} from "../../../src/sources/tdcc/run-repository";
import {
  stageSyncWriteRecords,
  promoteStagedSyncWrite,
} from "../../../src/features/sync/persistence";
import { connectorCursorStatement } from "../../../src/features/sync/connector-repository";
import {
  failTdccSyncRun,
  processTdccSyncChunk,
} from "../../../src/sources/tdcc/sync";
import { bankTransactionRecord } from "../../../src/features/sync/record-mapper";
import { encryptJson } from "../../../src/platform/crypto";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const now = "2026-09-13T00:00:00.000Z";

describe("同步鎖與原子寫入（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  beforeAll(async () => {
    harness = await createTestD1();
  }, 60_000);
  afterAll(async () => {
    await harness?.mf.dispose();
  });
  beforeEach(async () => {
    const db = harness.binding;
    await db.batch([
      db.prepare("DROP TRIGGER IF EXISTS fail_run_update"),
      db.prepare("DROP TRIGGER IF EXISTS fail_tdcc_item_insert"),
      ...[
        "einvoice_sync_run_items",
        "einvoice_sync_runs",
        "tdcc_sync_run_items",
        "tdcc_sync_runs",
        "sync_write_staging",
        "bank_transactions",
        "bank_balance_snapshots",
        "bank_accounts",
        "invoices",
        "connector_settings",
        "sync_jobs",
      ].map((table) => db.prepare(`DELETE FROM ${table}`)),
    ]);
  });

  it("每週複選保留舊單日設定，預設更新只影響繼承來源", async () => {
    const db = harness.binding;
    await db.batch([
      db.prepare(
        `UPDATE sync_schedule_settings SET interval_minutes = 10080,
         preferred_time = '06:00', preferred_weekday = 5, preferred_weekdays = NULL`,
      ),
      ...[
        ["esun", "inherit", 5],
        ["sinopac", "custom", 2],
      ].map(([connector, mode, weekday]) =>
        db
          .prepare(
            `INSERT INTO sync_jobs (id, connector_id, scope, schedule_mode,
           interval_minutes, preferred_time, preferred_weekday, next_run_at, created_at, updated_at)
           VALUES (?, ?, 'all', ?, 10080, '06:00', ?, ?, ?, ?)`,
          )
          .bind(`${connector}:all`, connector, mode, weekday, now, now, now),
      ),
    ]);
    const env = { DB: db } as Env;
    const legacy = await syncScheduleRoutes.request("/sync-schedule", {}, env);
    expect(await legacy.json()).toMatchObject({ preferredWeekdays: [5] });
    expect(await findSyncJob(db, "esun", "all")).toMatchObject({
      preferred_weekdays: [5],
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-09T00:00:00Z"));
    try {
      const response = await syncScheduleRoutes.request(
        "/sync-schedule",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intervalMinutes: 10080,
            preferredTime: "06:00",
            preferredWeekdays: [5, 1, 0, 3],
          }),
        },
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        preferredWeekdays: [0, 1, 3, 5],
      });
      expect(await getSyncJobs(db)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            connectorId: "esun",
            preferredWeekdays: [0, 1, 3, 5],
            nextRunAt: "2026-10-10T22:00:00.000Z",
          }),
          expect.objectContaining({
            connectorId: "sinopac",
            preferredWeekdays: [2],
            nextRunAt: now,
          }),
        ]),
      );
      const custom = await syncScheduleRoutes.request(
        "/sync-jobs/sinopac/all",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preferredWeekdays: [2, 4, 6] }),
        },
        env,
      );
      expect(custom.status).toBe(200);
      expect(await findSyncJob(db, "sinopac", "all")).toMatchObject({
        preferred_weekdays: [2, 4, 6],
        next_run_at: "2026-10-09T22:00:00.000Z",
      });
      const inherited = await syncScheduleRoutes.request(
        "/sync-jobs/sinopac/all",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scheduleMode: "inherit" }),
        },
        env,
      );
      expect(inherited.status).toBe(200);
      expect(await findSyncJob(db, "sinopac", "all")).toMatchObject({
        preferred_weekdays: [0, 1, 3, 5],
        next_run_at: "2026-10-10T22:00:00.000Z",
      });
      const invalid = await syncScheduleRoutes.request(
        "/sync-schedule",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intervalMinutes: 10080,
            preferredTime: "06:00",
            preferredWeekdays: [],
          }),
        },
        env,
      );
      expect(invalid.status).toBe(400);
      expect(await findSyncJob(db, "esun", "all")).toMatchObject({
        preferred_weekdays: [0, 1, 3, 5],
      });
      // 舊 migration 建立的繼承工作可能保留過時排程；計算下次執行仍須以預設排程為準。
      await db
        .prepare(
          `UPDATE sync_jobs SET interval_minutes = 1440, preferred_time = '05:00',
           preferred_weekday = 2, preferred_weekdays = '[2]' WHERE id = 'esun:all'`,
        )
        .run();
      expect(await findSyncJob(db, "esun", "all")).toMatchObject({
        interval_minutes: 10080,
        preferred_time: "06:00",
        preferred_weekdays: [0, 1, 3, 5],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("connector lock 競爭只有一方取得，舊 owner 不能續租或釋放", async () => {
    const db = harness.binding;
    await db
      .prepare(
        `INSERT INTO sync_jobs (id, connector_id, scope, interval_minutes, next_run_at, created_at, updated_at) VALUES ('tdcc:all', 'tdcc', 'all', 1440, ?, ?, ?)`,
      )
      .bind(now, now, now)
      .run();
    const input = {
      lockRowId: "tdcc:all",
      scope: "all",
      trigger: "manual" as const,
      leaseMs: 60_000,
    };
    const results = await Promise.all(
      ["a", "b"].map((runId) => acquireSyncJobLock(db, { ...input, runId })),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const owner = results[0] ? "a" : "b";
    const stale = owner === "a" ? "b" : "a";
    expect(await renewSyncJobLock(db, { ...input, runId: stale })).toBe(false);
    await releaseSyncJobLock(db, input.lockRowId, stale);
    expect(await acquireSyncJobLock(db, { ...input, runId: stale })).toBe(
      false,
    );
    expect(await renewSyncJobLock(db, { ...input, runId: owner })).toBe(true);
    await releaseSyncJobLock(db, input.lockRowId, owner);
    expect(await acquireSyncJobLock(db, { ...input, runId: stale })).toBe(true);
    expect(
      await acquireSyncJobLock(db, {
        ...input,
        lockRowId: "missing",
        runId: owner,
      }),
    ).toBe(false);
  });

  it("中信沿用預設或自訂每小時排程，同日再次到期仍可加入預設批次", async () => {
    const db = harness.binding;
    const current = "2026-10-12T00:00:00.000Z";
    await db.batch(
      ["ctbc", "esun"].flatMap((connector) => [
        db
          .prepare(
            `INSERT INTO sync_jobs (id, connector_id, scope, enabled, schedule_mode, interval_minutes, preferred_time, next_run_at, created_at, updated_at)
        VALUES (?, ?, 'all', 1, 'inherit', 60, '06:00', ?, ?, ?)`,
          )
          .bind(`${connector}:all`, connector, now, now, now),
        db
          .prepare(
            "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES (?, ?, 'config', ?, ?)",
          )
          .bind(connector, connector, now, now),
      ]),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(current));
    let batchId: string | null = null;
    try {
      const env = { DB: db } as Env;
      const response = await syncScheduleRoutes.request(
        "/sync-schedule",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            intervalMinutes: 60,
            preferredTime: "06:00",
            preferredWeekdays: [1],
          }),
        },
        env,
      );
      expect(response.status).toBe(200);
      expect(await findSyncJob(db, "ctbc", "all")).toMatchObject({
        interval_minutes: 60,
        next_run_at: "2026-10-12T01:00:00.000Z",
      });
      expect(await findSyncJob(db, "esun", "all")).toMatchObject({
        interval_minutes: 60,
      });
      const custom = await syncScheduleRoutes.request(
        "/sync-jobs/ctbc/all",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scheduleMode: "custom", intervalMinutes: 60 }),
        },
        env,
      );
      expect(await custom.json()).toMatchObject({ intervalMinutes: 60 });
      expect(
        (await getSyncJobs(db)).find((job) => job.connectorId === "ctbc"),
      ).toMatchObject({ intervalMinutes: 60 });
      // An hourly CTBC job is due again after an earlier attempt this Taipei day.
      await db.batch([
        db
          .prepare(
            "UPDATE sync_jobs SET next_run_at = ?, schedule_mode = 'inherit' WHERE connector_id IN ('ctbc', 'esun')",
          )
          .bind(current),
        db
          .prepare(
            "UPDATE sync_jobs SET last_run_at = ? WHERE connector_id = 'ctbc'",
          )
          .bind("2026-10-11T23:00:00.000Z"),
      ]);
      expect((await findNextDueSyncJob(db))?.connector_id).toBe("ctbc");
      batchId = await ensureDefaultScheduleBatch(db);
      expect(
        (
          await db
            .prepare(
              "SELECT connector_id FROM scheduled_sync_batch_results WHERE batch_id = ? ORDER BY connector_id",
            )
            .bind(batchId)
            .all()
        ).results,
      ).toEqual([{ connector_id: "ctbc" }, { connector_id: "esun" }]);
      expect(
        (await findNextDefaultScheduleBatchJob(db, batchId!))?.connector_id,
      ).toBe("ctbc");
    } finally {
      vi.useRealTimers();
      if (batchId)
        await db.batch([
          db
            .prepare(
              "DELETE FROM scheduled_sync_batch_results WHERE batch_id = ?",
            )
            .bind(batchId),
          db
            .prepare("DELETE FROM scheduled_sync_batches WHERE id = ?")
            .bind(batchId),
        ]);
    }
  });

  it("需使用者處理的工作手動失敗或中斷後，過期到期時間不會觸發新的預設批次", async () => {
    const db = harness.binding;
    // 2026-11-07 08:30（台北）預設批次後，兆豐停在 needs_user_action；
    // 19:13 手動同步失敗，下一次 tick 不應因殘留的 08:30 到期時間重跑整輪。
    const scheduledAt = "2026-11-07T00:30:00.000Z";
    const manualAt = "2026-11-07T11:13:00.000Z";
    const nextSlot = "2026-11-08T00:30:00.000Z";
    await db.batch([
      db.prepare(
        `UPDATE sync_schedule_settings SET interval_minutes = 1440,
         preferred_time = '08:30', preferred_weekday = 1, preferred_weekdays = NULL`,
      ),
      db.prepare("DELETE FROM scheduled_sync_batch_results"),
      db.prepare("DELETE FROM scheduled_sync_batches"),
      ...(
        [
          ["megabank", "needs_user_action", scheduledAt],
          ["hncb", "needs_user_action", scheduledAt],
          ["esun", "success", nextSlot],
        ] as const
      ).flatMap(([connector, status, nextRunAt]) => [
        db
          .prepare(
            `INSERT INTO sync_jobs (id, connector_id, scope, enabled, schedule_mode, interval_minutes, preferred_time, next_run_at, last_status, created_at, updated_at)
             VALUES (?, ?, 'all', 1, 'inherit', 1440, '08:30', ?, ?, ?, ?)`,
          )
          .bind(`${connector}:all`, connector, nextRunAt, status, now, now),
        db
          .prepare(
            "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES (?, ?, 'config', ?, ?)",
          )
          .bind(connector, connector, now, now),
      ]),
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(manualAt));
    try {
      expect(
        await acquireSyncJobLock(db, {
          lockRowId: "megabank:all",
          scope: "all",
          trigger: "manual",
          runId: "manual-run",
          leaseMs: 60_000,
        }),
      ).toBe(true);
      await markManualSyncFailure(
        db,
        "megabank",
        "all",
        { status: "failed", errorMessage: "登入失敗" },
        "manual-run",
      );
      await releaseSyncJobLock(db, "megabank:all", "manual-run");
      expect(await findSyncJob(db, "megabank", "all")).toMatchObject({
        last_status: "failed",
        next_run_at: nextSlot,
      });

      // 中斷的手動同步由 recovery 結案為 failed，同樣推進過期到期時間。
      await acquireSyncJobLock(db, {
        lockRowId: "hncb:all",
        scope: "all",
        trigger: "manual",
        runId: "interrupted-run",
        leaseMs: 1,
      });
      vi.setSystemTime(new Date(Date.parse(manualAt) + 60_000));
      await recoverStalledSyncRuns({ DB: db } as Env);
      expect(await findSyncJob(db, "hncb", "all")).toMatchObject({
        last_status: "failed",
        locked_by: null,
        next_run_at: nextSlot,
      });

      expect(await findNextDueSyncJob(db)).toBeNull();
      expect(
        await runSchedulerTick(
          { DB: db } as Env,
          {
            cron: "*/10 * * * *",
          } as ScheduledController,
        ),
      ).toBe(false);
      expect(
        await db
          .prepare("SELECT COUNT(*) AS count FROM scheduled_sync_batches")
          .first("count"),
      ).toBe(0);

      // 未過期的到期時間不因手動失敗而延後。
      await acquireSyncJobLock(db, {
        lockRowId: "esun:all",
        scope: "all",
        trigger: "manual",
        runId: "esun-run",
        leaseMs: 60_000,
      });
      await markManualSyncFailure(
        db,
        "esun",
        "all",
        { status: "failed", errorMessage: "連線逾時" },
        "esun-run",
      );
      expect(await findSyncJob(db, "esun", "all")).toMatchObject({
        last_status: "failed",
        next_run_at: nextSlot,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("鎖被接管後，舊同步不能寫入金融資料、cursor 或新工作的結果", async () => {
    const db = harness.binding;
    await db
      .prepare(
        `INSERT INTO sync_jobs (id, connector_id, scope, interval_minutes, next_run_at, created_at, updated_at) VALUES ('einvoice:all', 'einvoice', 'all', 1440, ?, ?, ?)`,
      )
      .bind(now, now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO connector_settings (id, connector_id, encrypted_config, sync_cursor, created_at, updated_at) VALUES ('einvoice', 'einvoice', 'config', 'old-cursor', ?, ?)`,
      )
      .bind(now, now)
      .run();
    const input = {
      lockRowId: "einvoice:all",
      scope: "all",
      trigger: "manual" as const,
      leaseMs: 60_000,
    };
    await acquireSyncJobLock(db, { ...input, runId: "old" });
    const guarded = guardSyncDatabase(
      db,
      { lockRowId: input.lockRowId, runId: "old" },
      new AbortController().signal,
    );
    const record = {
      entityType: "invoice" as const,
      recordKey: "stale",
      payload: {
        id: "stale",
        connector_id: "einvoice",
        source_id: "stale",
        invoice_date: "2026-10-05",
        amount: 120,
        created_at: now,
        updated_at: now,
      },
    };
    await stageSyncWriteRecords(guarded, "stale-write", [record]);
    expect(
      await promoteStagedSyncWrite(guarded, {
        runId: "stale-write",
        entityTypes: ["invoice"],
        finalizeStatements: [
          connectorCursorStatement(guarded, "einvoice", "current-cursor", now),
        ],
      }),
    ).toEqual({ invoices: 1, bankTransactions: 0, investmentTransactions: 0 });
    await stageSyncWriteRecords(guarded, "stale-write", [
      { ...record, payload: { ...record.payload, amount: 999 } },
    ]);
    await db
      .prepare("UPDATE sync_jobs SET locked_until = ? WHERE id = ?")
      .bind(now, input.lockRowId)
      .run();
    expect(await renewSyncJobLock(db, { ...input, runId: "old" })).toBe(false);
    expect(await acquireSyncJobLock(db, { ...input, runId: "new" })).toBe(true);
    await expect(
      promoteStagedSyncWrite(guarded, {
        runId: "stale-write",
        entityTypes: ["invoice"],
        finalizeStatements: [
          connectorCursorStatement(guarded, "einvoice", "stale-cursor", now),
        ],
      }),
    ).rejects.toBeInstanceOf(SyncLockLostError);
    const job = (await findSyncJob(db, "einvoice", "all"))!;
    expect(await completeSyncJob(db, job, "old")).toBe(false);
    expect(
      await failSyncJob(
        db,
        job,
        { status: "failed", errorMessage: "old error" },
        "old",
      ),
    ).toBe(false);
    expect(
      await db.prepare("SELECT COUNT(*) AS count FROM invoices").first("count"),
    ).toBe(1);
    expect(
      await db.prepare("SELECT amount FROM invoices").first("amount"),
    ).toBe(120);
    expect(
      await db
        .prepare("SELECT sync_cursor FROM connector_settings")
        .first("sync_cursor"),
    ).toBe("current-cursor");
    expect(
      await db.prepare("SELECT locked_by, last_status FROM sync_jobs").first(),
    ).toEqual({ locked_by: "new", last_status: null });
  });

  it("失去續租或達到執行期限會停止等待，並拒絕遲到寫入", async () => {
    const db = harness.binding;
    const controller = new AbortController();
    const guarded = guardSyncDatabase(
      db,
      { lockRowId: "einvoice:all", runId: "run" },
      controller.signal,
    );
    controller.abort(new SyncTimeoutError());
    await expect(
      guarded.prepare("DELETE FROM connector_settings").run(),
    ).rejects.toBeInstanceOf(SyncTimeoutError);
    const env = { DB: db } as Env;
    const expired = createSyncExecution(
      env,
      { lockRowId: "einvoice:all", runId: "run" },
      { deadline: Date.now() - 1 },
    );
    const task = vi.fn();
    try {
      await expect(expired.run(task)).rejects.toBeInstanceOf(SyncTimeoutError);
      expect(task).not.toHaveBeenCalled();
    } finally {
      expired.stop();
    }
    vi.useFakeTimers();
    const renew = vi.spyOn(dbApi, "renewSyncJobLock").mockResolvedValue(false);
    const execution = createSyncExecution(env, {
      lockRowId: "einvoice:all",
      runId: "run",
    });
    try {
      const rejected = expect(
        execution.run(() => new Promise<never>(() => {})),
      ).rejects.toThrow("同步鎖已失效");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await rejected;
    } finally {
      execution.stop();
      renew.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["einvoice", "tdcc"] as const)(
    "%s chunk 被另一個 invocation 接管後，舊 chunk 無法寫入",
    async (connectorId) => {
      const db = harness.binding;
      const lockRowId = `${connectorId}:all`;
      await db
        .prepare(
          `INSERT INTO sync_jobs (id, connector_id, scope, interval_minutes, next_run_at, created_at, updated_at)
      VALUES (?, ?, 'all', 1440, ?, ?, ?)`,
        )
        .bind(lockRowId, connectorId, now, now, now)
        .run();
      await db
        .prepare(
          `INSERT INTO connector_settings (id, connector_id, encrypted_config, sync_cursor, created_at, updated_at)
      VALUES (?, ?, 'config', 'old-cursor', ?, ?)`,
        )
        .bind(connectorId, connectorId, now, now)
        .run();
      const create =
        connectorId === "einvoice"
          ? createOrGetActiveEinvoiceRun
          : createOrGetActiveTdccRun;
      const acquire =
        connectorId === "einvoice"
          ? acquireEinvoiceRunChunkLease
          : acquireTdccRunLease;
      await create(db, { id: "run", trigger: "manual" });
      await acquireSyncJobLock(db, {
        lockRowId,
        runId: "run",
        scope: "all",
        trigger: "manual",
        leaseMs: 60_000,
      });
      await acquire(db, { runId: "run", owner: "old", leaseMs: 60_000 });
      const guarded = guardSyncDatabase(
        db,
        { lockRowId, runId: "run" },
        new AbortController().signal,
        { connectorId, owner: "old" },
      );
      await db
        .prepare(
          `UPDATE ${connectorId}_sync_runs SET ${connectorId === "einvoice" ? "chunk_lease_expires_at" : "lease_expires_at"} = ?`,
        )
        .bind(now)
        .run();
      expect(
        await acquire(db, { runId: "run", owner: "new", leaseMs: 60_000 }),
      ).toBe(true);
      await expect(
        guarded.batch([
          connectorCursorStatement(guarded, connectorId, "late-cursor", now),
          guarded
            .prepare(
              "UPDATE sync_jobs SET last_status = 'success' WHERE id = ?",
            )
            .bind(lockRowId),
        ]),
      ).rejects.toBeInstanceOf(SyncLockLostError);
      expect(
        await db
          .prepare("SELECT sync_cursor FROM connector_settings")
          .first("sync_cursor"),
      ).toBe("old-cursor");
      expect(
        await db
          .prepare("SELECT locked_by, last_status FROM sync_jobs")
          .first(),
      ).toEqual({ locked_by: "run", last_status: null });
    },
  );

  it("Cron 補送停滯 run、略過有效租約，逾時結案後可以建立新 run", async () => {
    const db = harness.binding;
    const current = Date.now();
    const stale = new Date(current - 4 * 60_000).toISOString();
    for (const connectorId of ["einvoice", "tdcc"] as const)
      await db
        .prepare(
          `INSERT INTO sync_jobs (id, connector_id, scope, interval_minutes, next_run_at, created_at, updated_at) VALUES (?, ?, 'all', 1440, ?, ?, ?)`,
        )
        .bind(`${connectorId}:all`, connectorId, stale, stale, stale)
        .run();
    await createOrGetActiveEinvoiceRun(db, {
      id: "invoice-run",
      trigger: "manual",
      now: stale,
    });
    await createOrGetActiveTdccRun(db, {
      id: "tdcc-run",
      trigger: "manual",
      scope: "bank",
      now: stale,
    });
    await acquireTdccRunLease(db, {
      runId: "tdcc-run",
      owner: "live",
      leaseMs: 60_000,
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const env = { DB: db, SYNC_QUEUE: { send } } as unknown as Env;
    let jobs = await getSyncJobs(db);
    expect(jobs.find((job) => job.connectorId === "einvoice")).toMatchObject({
      running: true,
      runId: "invoice-run",
      phase: "stalled",
      retryAfterSeconds: 0,
    });
    expect(jobs.find((job) => job.connectorId === "tdcc")).toMatchObject({
      running: true,
      runId: "tdcc-run",
      phase: "queued",
      lockScope: "bank",
      lockTrigger: "manual",
    });
    await recoverStalledSyncRuns(env);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      type: "run-einvoice-chunk",
      runId: "invoice-run",
    });
    await db
      .prepare(
        "UPDATE einvoice_sync_runs SET created_at = ?, updated_at = ? WHERE id = ?",
      )
      .bind(new Date(current - 11 * 60_000).toISOString(), stale, "invoice-run")
      .run();
    await recoverStalledSyncRuns(env);
    jobs = await getSyncJobs(db);
    expect(jobs.find((job) => job.connectorId === "einvoice")).toMatchObject({
      running: false,
      lastStatus: "failed",
      lockedBy: null,
    });
    // 手動 run 逾時失敗時，過期的到期時間推進到下一個時段，不立刻觸發排程。
    expect(
      Date.parse((await findSyncJob(db, "einvoice", "all"))!.next_run_at),
    ).toBeGreaterThan(current);
    expect(
      (
        await createOrGetActiveEinvoiceRun(db, {
          id: "retry",
          trigger: "manual",
        })
      ).created,
    ).toBe(true);
  });

  it("集保首次完成分段同步啟用排程，後續成功與重送保留手動關閉及自訂排程", async () => {
    const db = harness.binding;
    const key = "11".repeat(32);
    const encryptedConfig = await encryptJson(
      { userId: "A123456789", password: "synthetic" },
      key,
    );
    const encryptedSession = await encryptJson(
      {
        deviceId: "synthetic-device",
        devType: "Android",
        devModel: "synthetic",
        session: { tokenId: "synthetic-token", richUrl: null },
      },
      key,
    );
    await db.batch([
      db
        .prepare(
          `INSERT INTO sync_jobs (id, connector_id, scope, enabled, schedule_mode, interval_minutes, preferred_time, preferred_weekdays, next_run_at, created_at, updated_at)
           VALUES ('tdcc:all', 'tdcc', 'all', 0, 'custom', 10080, '09:30', '[1,3,5]', ?, ?, ?)`,
        )
        .bind(now, now, now),
      db
        .prepare(
          "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES ('tdcc', 'tdcc', ?, ?, ?)",
        )
        .bind(encryptedConfig, now, now),
    ]);
    const env = { DB: db, CONFIG_ENCRYPTION_KEY: key } as Env;
    const schedule = {
      schedule_mode: "custom",
      interval_minutes: 10080,
      preferred_time: "09:30",
      preferred_weekdays: "[1,3,5]",
    };
    const job = () => db.prepare("SELECT * FROM sync_jobs").first();
    for (const [index, id] of ["first", "second"].entries()) {
      await createOrGetActiveTdccRun(db, {
        id,
        trigger: "manual",
        encryptedConfig,
        encryptedSession,
        phase: "promote",
      });
      await updateTdccRunState(db, { runId: id, status: "processing" });
      expect(await processTdccSyncChunk(env, id)).toEqual({
        status: "completed",
      });
      expect(await job()).toMatchObject({
        ...schedule,
        enabled: index === 0 ? 1 : 0,
        last_status: "success",
        last_success_at: expect.any(String),
        locked_by: null,
      });
      await db.prepare("UPDATE sync_jobs SET enabled = 0").run();
      expect(await processTdccSyncChunk(env, id)).toEqual({
        status: "terminal",
      });
      expect(await job()).toMatchObject({ ...schedule, enabled: 0 });
    }
  });

  it("集保 initialize 重試時原子替換上一輪 snapshot staging，隱藏定存不殘留且保留交易 staging", async () => {
    const db = harness.binding;
    const key = "11".repeat(32);
    const encryptedConfig = await encryptJson(
      {
        userId: "A123456789",
        password: "synthetic",
        deviceId: "synthetic-device",
        devType: "Android:14",
        devModel: "synthetic",
        session: { tokenId: "synthetic-token", richUrl: null },
      },
      key,
    );
    await db.batch([
      db
        .prepare(
          `INSERT INTO sync_jobs (id, connector_id, scope, enabled, interval_minutes, next_run_at, created_at, updated_at)
           VALUES ('tdcc:all', 'tdcc', 'all', 1, 1440, ?, ?, ?)`,
        )
        .bind(now, now, now),
      db
        .prepare(
          "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES ('tdcc', 'tdcc', ?, ?, ?)",
        )
        .bind(encryptedConfig, now, now),
    ]);
    const runId = "tdcc-init-retry";
    await createOrGetActiveTdccRun(db, {
      id: runId,
      trigger: "manual",
      scope: "bank",
      encryptedConfig,
      phase: "initialize",
    });

    let hideTimeDeposit = false;
    const jsonResponse = (body: unknown) =>
      new Response(
        JSON.stringify({
          responseHeader: { returnCode: "0000", returnMsg: "OK" },
          responseBody: body,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/TR001")) return jsonResponse({ accounts: [] });
        if (url.endsWith("/TR051V1")) return jsonResponse({ fundDetails: [] });
        if (url.endsWith("/tsp/TSP006")) {
          return jsonResponse({
            tspAccountInfos: [
              {
                bankId: "812",
                execStatue: "0000",
                tspAccount: [
                  {
                    accountNo: "000000001234",
                    accountType: "台幣活存帳戶",
                    currency: "TWD",
                    balanceAmt: "100",
                    isShow: true,
                  },
                ],
                tspTimeAccounts: [
                  {
                    accountNo: "000000007777",
                    receiptNo: "RETRY1",
                    accountType: "",
                    currency: "TWD",
                    amount: "50000.0",
                    valueDate: "20270104",
                    maturityDate: "20280104",
                    isShow: !hideTimeDeposit,
                  },
                ],
              },
            ],
          });
        }
        if (url.endsWith("/tsp/TSP007")) {
          return jsonResponse({ transactionDetails: [] });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const env = { DB: db, CONFIG_ENCRYPTION_KEY: key } as Env;
    try {
      // 首次初始化寫入 snapshot staging 後，在建立分頁工作時失敗。
      await db
        .prepare(
          `CREATE TRIGGER fail_tdcc_item_insert
           BEFORE INSERT ON tdcc_sync_run_items
           BEGIN
             SELECT RAISE(ABORT, 'synthetic_init_retry');
           END`,
        )
        .run();
      await expect(processTdccSyncChunk(env, runId)).rejects.toThrow();

      // 確認上一輪的定存已進入 staging，且 run 仍停留在 initialize 階段。
      expect(
        await db
          .prepare(
            `SELECT COUNT(*) AS n FROM sync_write_staging
             WHERE run_id = ? AND record_key = 'tdcc:settlement:812:000000007777:time:RETRY1:TWD'`,
          )
          .bind(runId)
          .first("n"),
      ).toBe(1);

      // 預先放入一筆同 run 的交易 staging，驗證重試只替換 snapshot entity types。
      await stageSyncWriteRecords(db, runId, [
        bankTransactionRecord(
          "tdcc",
          {
            accountId: "settlement:812:000000001234:TWD",
            sourceId: "retry-preserved-tx",
            postedDate: "2027-01-04",
            amount: 100,
            currency: "TWD",
            description: "轉入",
          },
          now,
        ),
      ]);

      // 解除失敗並重試同一 run；此時該定存已改為 isShow: false。
      await db.prepare("DROP TRIGGER fail_tdcc_item_insert").run();
      hideTimeDeposit = true;

      let outcome = await processTdccSyncChunk(env, runId);
      let guard = 0;
      while (outcome.status === "continue" && guard < 5) {
        outcome = await processTdccSyncChunk(env, runId);
        guard += 1;
      }
      expect(outcome).toEqual({ status: "completed" });

      expect(
        await db
          .prepare(
            `SELECT source_id FROM bank_accounts
             WHERE connector_id = 'tdcc'
             ORDER BY source_id`,
          )
          .all<{ source_id: string }>(),
      ).toMatchObject({
        results: [{ source_id: "settlement:812:000000001234:TWD" }],
      });
      expect(
        await db
          .prepare(
            `SELECT COUNT(*) AS n FROM bank_balance_snapshots
             WHERE account_id = 'tdcc:settlement:812:000000007777:time:RETRY1:TWD'`,
          )
          .first("n"),
      ).toBe(0);
      expect(
        await db
          .prepare(
            `SELECT source_id FROM bank_transactions
             WHERE source_id = 'retry-preserved-tx'`,
          )
          .first<{ source_id: string }>(),
      ).toEqual({ source_id: "retry-preserved-tx" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("集保失敗結案、結果與 staging 清理一起提交，失敗時全部回滾", async () => {
    const db = harness.binding;
    await db
      .prepare(
        `INSERT INTO sync_jobs (id, connector_id, scope, enabled, interval_minutes, next_run_at, created_at, updated_at)
      VALUES ('tdcc:all', 'tdcc', 'all', 0, 1440, ?, ?, ?)`,
      )
      .bind(now, now, now)
      .run();
    await createOrGetActiveTdccRun(db, { id: "run", trigger: "manual" });
    await stageSyncWriteRecords(db, "run", [
      { entityType: "invoice", recordKey: "staged", payload: { id: "staged" } },
    ]);
    await db
      .prepare(
        `CREATE TRIGGER fail_run_update BEFORE UPDATE ON tdcc_sync_runs
      BEGIN SELECT RAISE(ABORT, 'synthetic finalization failure'); END`,
      )
      .run();
    const env = { DB: db } as Env;
    await expect(
      failTdccSyncRun(env, "run", new Error("failed"), true),
    ).rejects.toThrow();
    expect(
      await db.prepare("SELECT status FROM tdcc_sync_runs").first("status"),
    ).toBe("queued");
    expect(
      await db
        .prepare("SELECT locked_by, last_status, enabled FROM sync_jobs")
        .first(),
    ).toEqual({ locked_by: "run", last_status: null, enabled: 0 });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM sync_write_staging")
        .first("count"),
    ).toBe(1);
    await db.prepare("DROP TRIGGER fail_run_update").run();
    expect(await failTdccSyncRun(env, "run", new Error("failed"), true)).toBe(
      true,
    );
    expect(
      await db.prepare("SELECT status FROM tdcc_sync_runs").first("status"),
    ).toBe("failed");
    expect(
      await db
        .prepare("SELECT locked_by, last_status, enabled FROM sync_jobs")
        .first(),
    ).toEqual({ locked_by: null, last_status: "failed", enabled: 0 });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM sync_write_staging")
        .first("count"),
    ).toBe(0);
  });

  for (const run of [
    {
      name: "einvoice",
      create: createOrGetActiveEinvoiceRun,
      acquire: acquireEinvoiceRunChunkLease,
      renew: renewEinvoiceRunChunkLease,
      release: releaseEinvoiceRunChunkLease,
      complete: completeEinvoiceRun,
      refresh: claimEinvoiceRunSessionRefresh,
    },
    {
      name: "tdcc",
      create: createOrGetActiveTdccRun,
      acquire: acquireTdccRunLease,
      renew: renewTdccRunLease,
      release: releaseTdccRunLease,
      complete: finalizeTdccRun,
      refresh: undefined,
    },
  ]) {
    it(`${run.name} 保留 active run conflict、lease 到期邊界與 terminal guard`, async () => {
      const db = harness.binding;
      const created = await run.create(db, {
        id: run.name,
        trigger: "manual",
        now,
      });
      expect(created.created).toBe(true);
      const conflict = await run.create(db, {
        id: "other",
        trigger: "scheduled",
        now,
      });
      expect(conflict.created).toBe(false);
      expect(conflict.run.id).toBe(run.name);
      expect(conflict.run.trigger).toBe("manual");
      if (run.refresh) {
        const refresh = run.refresh;
        const refreshes = await Promise.all(
          [1, 2].map(() => refresh(db, { runId: run.name, now })),
        );
        expect(refreshes.filter(Boolean)).toHaveLength(1);
      }
      const input = { runId: run.name, leaseMs: 1000, now: new Date(now) };
      const results = await Promise.all(
        ["a", "b"].map((owner) => run.acquire(db, { ...input, owner })),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const owner = results[0] ? "a" : "b";
      const stale = owner === "a" ? "b" : "a";
      expect(await run.renew(db, { ...input, owner: stale })).toBe(false);
      expect(
        await run.release(db, { runId: run.name, owner: stale, now }),
      ).toBe(false);
      expect(await run.renew(db, { ...input, owner })).toBe(true);
      expect(
        await run.acquire(db, {
          ...input,
          owner: stale,
          now: new Date(Date.parse(now) + 1000),
        }),
      ).toBe(false);
      expect(
        await run.acquire(db, {
          ...input,
          owner: stale,
          now: new Date(Date.parse(now) + 1001),
        }),
      ).toBe(true);
      expect(await run.release(db, { runId: run.name, owner, now })).toBe(
        false,
      );
      expect(
        await run.complete(db, { runId: run.name, status: "completed", now }),
      ).toBe(true);
      expect(
        await run.acquire(db, {
          ...input,
          owner,
          now: new Date(Date.parse(now) + 5000),
        }),
      ).toBe(false);
      expect(await run.renew(db, { ...input, owner: stale })).toBe(false);
      expect(
        await run.complete(db, { runId: run.name, status: "failed", now }),
      ).toBe(false);
    });
  }

  it("Drizzle 更新失敗不洩漏 session 參數或底層 cause", async () => {
    const db = harness.binding;
    await createOrGetActiveTdccRun(db, { id: "tdcc", trigger: "manual", now });
    await db
      .prepare(
        `CREATE TRIGGER fail_run_update BEFORE UPDATE ON tdcc_sync_runs BEGIN SELECT RAISE(ABORT, 'synthetic-secret'); END`,
      )
      .run();
    const error = await updateTdccRunState(db, {
      runId: "tdcc",
      encryptedSession: "synthetic-secret",
      now,
    }).catch((error) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("Database query failed.");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain("synthetic-secret");
  });

  it("promotion 中途失敗回滾前置寫入，重試保留 count offset、cursor、finalize 與 cleanup", async () => {
    const db = harness.binding;
    await db
      .prepare(
        `INSERT INTO connector_settings (id, connector_id, encrypted_config, sync_cursor, created_at, updated_at) VALUES ('tdcc', 'tdcc', 'synthetic', 'old', ?, ?)`,
      )
      .bind(now, now)
      .run();
    await stageSyncWriteRecords(db, "staged", [
      {
        entityType: "invoice",
        recordKey: "invoice",
        payload: {
          id: "invoice",
          connector_id: "einvoice",
          source_id: "source",
          invoice_number: "AB12345678",
          invoice_date: "2026-09-13",
          seller_name: "Synthetic",
          amount: 100,
          raw_payload: "{}",
          created_at: now,
          updated_at: now,
        },
      },
    ]);
    const before = db.prepare(
      "UPDATE connector_settings SET public_config = '{}' WHERE connector_id = 'tdcc'",
    );
    const cursor = connectorCursorStatement(db, "tdcc", "new", now);
    await expect(
      promoteStagedSyncWrite(db, {
        runId: "staged",
        entityTypes: ["invoice"],
        beforePromoteStatements: [before],
        afterPromoteStatements: [
          db.prepare(
            "INSERT INTO connector_settings SELECT * FROM connector_settings WHERE connector_id = 'tdcc'",
          ),
        ],
        finalizeStatements: [cursor],
      }),
    ).rejects.toThrow();
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM invoices").first("n"),
    ).toBe(0);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM sync_write_staging")
        .first("n"),
    ).toBe(1);
    expect(
      await db
        .prepare(
          "SELECT public_config, sync_cursor FROM connector_settings WHERE connector_id = 'tdcc'",
        )
        .first(),
    ).toEqual({ public_config: null, sync_cursor: "old" });
    const counts = await promoteStagedSyncWrite(db, {
      runId: "staged",
      entityTypes: ["invoice"],
      beforePromoteStatements: [before],
      finalizeStatements: [cursor],
    });
    expect(counts).toMatchObject({
      invoices: 1,
      bankTransactions: 0,
      investmentTransactions: 0,
    });
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM sync_write_staging")
        .first("n"),
    ).toBe(0);
    expect(
      await db
        .prepare(
          "SELECT public_config, sync_cursor FROM connector_settings WHERE connector_id = 'tdcc'",
        )
        .first(),
    ).toEqual({ public_config: "{}", sync_cursor: "new" });
  });

  it("批次仍有未完成成員時 claimCompletedDefaultScheduleBatch 短路跳過金融快照查詢", async () => {
    const db = harness.binding;
    await db.batch([
      db.prepare("DELETE FROM scheduled_sync_batch_results"),
      db.prepare("DELETE FROM scheduled_sync_batches"),
      db
        .prepare(
          `INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at)
           VALUES ('esun', 'esun', 'cfg', ?, ?), ('sinopac', 'sinopac', 'cfg', ?, ?)`,
        )
        .bind(now, now, now, now),
      db
        .prepare(
          `INSERT INTO sync_jobs (id, connector_id, scope, enabled, schedule_mode, interval_minutes, next_run_at, created_at, updated_at)
           VALUES ('esun:all', 'esun', 'all', 1, 'inherit', 1440, ?, ?, ?),
                  ('sinopac:all', 'sinopac', 'all', 1, 'inherit', 1440, ?, ?, ?)`,
        )
        .bind(now, now, now, now, now, now),
      db
        .prepare(
          `INSERT INTO scheduled_sync_batches (id, schedule_key, created_at, is_baseline)
           VALUES ('batch-short-circuit', 'default', ?, 0)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO scheduled_sync_batch_results (batch_id, job_id, connector_id, status, completed_at)
           VALUES ('batch-short-circuit', 'esun:all', 'esun', 'success', ?),
                  ('batch-short-circuit', 'sinopac:all', 'sinopac', NULL, NULL)`,
        )
        .bind(now),
    ]);

    const executedSql: string[] = [];
    const trackedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (query: string) => {
            executedSql.push(query);
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    expect(
      await claimCompletedDefaultScheduleBatch(
        trackedDb,
        "batch-short-circuit",
      ),
    ).toBeNull();
    expect(
      executedSql.some((query) => query.includes("bank_balance_snapshots")),
    ).toBe(false);

    await db
      .prepare(
        `UPDATE scheduled_sync_batch_results
         SET status = 'success', completed_at = ?
         WHERE batch_id = 'batch-short-circuit' AND job_id = 'sinopac:all'`,
      )
      .bind(now)
      .run();

    executedSql.length = 0;
    const notifications = await claimCompletedDefaultScheduleBatch(
      trackedDb,
      "batch-short-circuit",
    );
    expect(notifications).toEqual([
      { connectorId: "esun", status: "success" },
      { connectorId: "sinopac", status: "success" },
    ]);
    expect(
      executedSql.some((query) => query.includes("bank_balance_snapshots")),
    ).toBe(true);

    await db.prepare("DELETE FROM scheduled_sync_batches").run();
  });

  it.each(["run-next-scheduled-sync", "finalize-scheduled-batch"] as const)(
    "預設批次進行中不重算交易，全部完成後由 %s 結案並只重算一次",
    async (closingMessage) => {
      const db = harness.binding;
      const due = "2026-01-01T00:00:00.000Z";
      await db.batch([
        db.prepare("DELETE FROM scheduled_sync_batches"),
        ...(["esun", "tdcc"] as const).flatMap((connector) => [
          db
            .prepare(
              `INSERT INTO sync_jobs (id, connector_id, scope, enabled, schedule_mode, interval_minutes, next_run_at, created_at, updated_at)
             VALUES (?, ?, 'all', 1, 'inherit', 1440, ?, ?, ?)`,
            )
            .bind(`${connector}:all`, connector, due, now, now),
          // 無法解密的設定讓來源在連線前就失敗，不會啟動瀏覽器或對外連線。
          db
            .prepare(
              "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES (?, ?, 'invalid', ?, ?)",
            )
            .bind(connector, connector, now, now),
        ]),
      ]);
      const batchId = (await ensureDefaultScheduleBatch(db))!;
      const { run } = await createOrGetActiveTdccRun(db, {
        id: "tdcc-batch-run",
        trigger: "scheduled",
        scheduledBatchId: batchId,
      });
      await db.batch([
        db
          .prepare(
            `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at)
           VALUES ('batch-account', 'esun', 'batch-account', 'savings', 'TWD', ?, ?)`,
          )
          .bind(now, now),
        db
          .prepare(
            `INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, created_at, updated_at)
           VALUES ('batch-tx', 'esun', 'batch-account', 'batch-tx', '2026-09-01', -100, 'TWD', '測試商店', ?, ?)`,
          )
          .bind(now, now),
      ]);

      const steps: string[] = [];
      const publishes = () => steps.filter((step) => step === "publish").length;
      const trackedDb = new Proxy(db, {
        get(target, prop) {
          if (prop === "prepare")
            return (query: string) => {
              if (query.includes("notification_preferences"))
                steps.push("notify");
              if (query.includes("SET published=revision"))
                steps.push("publish");
              if (query.includes("recurring_expense_snapshot"))
                steps.push("recurring");
              return target.prepare(query);
            };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const send = vi.fn().mockResolvedValue(undefined);
      const env = { DB: trackedDb, SYNC_QUEUE: { send } } as unknown as Env;
      const deliver = async (body: SyncQueueMessage) => {
        send.mockClear();
        const ack = vi.fn();
        await worker.queue(
          {
            queue: "sync",
            messages: [{ id: "m", body, attempts: 1, ack, retry: vi.fn() }],
          } as unknown as MessageBatch<SyncQueueMessage>,
          env,
        );
        expect(ack).toHaveBeenCalledOnce();
      };
      const completedAt = () =>
        db
          .prepare(
            "SELECT completed_at FROM scheduled_sync_batches WHERE id = ?",
          )
          .bind(batchId)
          .first("completed_at");
      const chained = [
        { type: "run-next-scheduled-sync" },
        { delaySeconds: 20 },
      ] as const;
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        // 集保仍在執行：這則訊息只同步玉山，不結案也不重算。
        await deliver({ type: "run-next-scheduled-sync" });
        expect(send.mock.calls).toEqual([chained]);
        expect(await completedAt()).toBeNull();
        expect(publishes()).toBe(0);

        // 還有成員未完成時，結案訊息不做任何事，也不延長串接。
        await deliver({ type: "finalize-scheduled-batch" });
        expect(send).not.toHaveBeenCalled();
        expect(await completedAt()).toBeNull();

        // 集保完成後只送出結案訊息，不在同一次執行內結案。
        expect(
          await failTdccSyncRun(env, run.id, new Error("synthetic"), true),
        ).toBe(true);
        expect(send.mock.calls).toEqual([
          [{ type: "finalize-scheduled-batch" }],
        ]);
        expect(await completedAt()).toBeNull();
        expect(publishes()).toBe(0);

        // 結案獨佔一次執行：scheduler 訊息把到期工作留給下一則，結案訊息不另開串接。
        await db
          .prepare("UPDATE sync_jobs SET next_run_at = ?")
          .bind(due)
          .run();
        await deliver({ type: closingMessage });
        expect(send.mock.calls).toEqual(
          closingMessage === "run-next-scheduled-sync" ? [chained] : [],
        );
        expect(await completedAt()).toEqual(expect.any(String));
        expect(await findOpenDefaultScheduleBatchId(db)).toBeNull();
        // 先推播才不會被重算超限中斷；先發布再分析定期支出，分析才不會自己重算一次。
        expect(steps.slice(0, 3)).toEqual(["notify", "publish", "recurring"]);
        expect(publishes()).toBe(1);
        expect(
          await db
            .prepare(
              `SELECT (SELECT published = revision FROM bank_result_state) AS published,
                    (SELECT COUNT(*) FROM bank_transaction_results WHERE transaction_id = 'batch-tx') AS results,
                    (SELECT analyzed_at IS NOT NULL FROM recurring_expense_snapshot) AS analyzed`,
            )
            .first(),
        ).toEqual({ published: 1, results: 1, analyzed: 1 });

        // 結案後的下一則訊息沒有到期工作，串接結束且不再重算。
        await db
          .prepare("UPDATE sync_jobs SET next_run_at = '2999-01-01T00:00:00Z'")
          .run();
        await deliver({ type: "run-next-scheduled-sync" });
        expect(send).not.toHaveBeenCalled();
        expect(publishes()).toBe(1);

        // 沒有進行中的批次時，維持每次執行後重算。
        await db
          .prepare(
            "UPDATE bank_transactions SET amount = -120 WHERE id = 'batch-tx'",
          )
          .run();
        await deliver({ type: "run-next-scheduled-sync" });
        expect(publishes()).toBe(2);
      } finally {
        vi.restoreAllMocks();
        await db.batch([
          db.prepare("DELETE FROM bank_transactions"),
          db.prepare("DELETE FROM bank_accounts"),
          db.prepare("DELETE FROM scheduled_sync_batches"),
        ]);
      }
    },
  );

  it("recoverStalledSyncRuns 清除超過保留期的已結案分段同步 run 並級聯刪除 items", async () => {
    const db = harness.binding;
    const oldCompleted = new Date(
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const recentCompleted = new Date(
      Date.now() - 2 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const activeCreated = new Date().toISOString();

    await db.batch([
      db
        .prepare(
          `INSERT INTO einvoice_sync_runs (id, trigger, status, created_at, updated_at, completed_at)
           VALUES ('einvoice-old', 'scheduled', 'completed', ?, ?, ?),
                  ('einvoice-recent', 'scheduled', 'failed', ?, ?, ?),
                  ('einvoice-active', 'manual', 'processing', ?, ?, NULL)`,
        )
        .bind(
          oldCompleted,
          oldCompleted,
          oldCompleted,
          recentCompleted,
          recentCompleted,
          recentCompleted,
          activeCreated,
          activeCreated,
        ),
      db
        .prepare(
          `INSERT INTO einvoice_sync_run_items (id, run_id, invoice_source_id, header_json, normalized_invoice_json, status, created_at, updated_at)
           VALUES ('einvoice-old:1', 'einvoice-old', 'inv-1', '{}', '{}', 'done', ?, ?),
                  ('einvoice-recent:1', 'einvoice-recent', 'inv-2', '{}', '{}', 'done', ?, ?),
                  ('einvoice-active:1', 'einvoice-active', 'inv-3', '{}', '{}', 'pending', ?, ?)`,
        )
        .bind(
          oldCompleted,
          oldCompleted,
          recentCompleted,
          recentCompleted,
          activeCreated,
          activeCreated,
        ),
      db
        .prepare(
          `INSERT INTO tdcc_sync_runs (id, trigger, scope, phase, status, created_at, updated_at, completed_at)
           VALUES ('tdcc-old', 'scheduled', 'all', 'finalize', 'completed', ?, ?, ?),
                  ('tdcc-recent', 'scheduled', 'all', 'finalize', 'needs_user_action', ?, ?, ?),
                  ('tdcc-active', 'manual', 'all', 'bank', 'processing', ?, ?, NULL)`,
        )
        .bind(
          oldCompleted,
          oldCompleted,
          oldCompleted,
          recentCompleted,
          recentCompleted,
          recentCompleted,
          activeCreated,
          activeCreated,
        ),
      db
        .prepare(
          `INSERT INTO tdcc_sync_run_items (id, run_id, task_type, task_key, page_cursor, task_json, status, created_at, updated_at)
           VALUES ('tdcc-old:1', 'tdcc-old', 'bank', 'k1', '', '{}', 'done', ?, ?),
                  ('tdcc-recent:1', 'tdcc-recent', 'bank', 'k2', '', '{}', 'done', ?, ?),
                  ('tdcc-active:1', 'tdcc-active', 'bank', 'k3', '', '{}', 'pending', ?, ?)`,
        )
        .bind(
          oldCompleted,
          oldCompleted,
          recentCompleted,
          recentCompleted,
          activeCreated,
          activeCreated,
        ),
    ]);

    const send = vi.fn().mockResolvedValue(undefined);
    await recoverStalledSyncRuns({
      DB: db,
      SYNC_QUEUE: { send },
    } as unknown as Env);

    expect(
      (
        await db
          .prepare("SELECT id FROM einvoice_sync_runs ORDER BY id")
          .all<{ id: string }>()
      ).results.map((r) => r.id),
    ).toEqual(["einvoice-active", "einvoice-recent"]);
    expect(
      (
        await db
          .prepare("SELECT id FROM einvoice_sync_run_items ORDER BY id")
          .all<{ id: string }>()
      ).results.map((r) => r.id),
    ).toEqual(["einvoice-active:1", "einvoice-recent:1"]);
    expect(
      (
        await db
          .prepare("SELECT id FROM tdcc_sync_runs ORDER BY id")
          .all<{ id: string }>()
      ).results.map((r) => r.id),
    ).toEqual(["tdcc-active", "tdcc-recent"]);
    expect(
      (
        await db
          .prepare("SELECT id FROM tdcc_sync_run_items ORDER BY id")
          .all<{ id: string }>()
      ).results.map((r) => r.id),
    ).toEqual(["tdcc-active:1", "tdcc-recent:1"]);
  });

  it("AI 水印與股票成本查詢皆命中 D1 索引", async () => {
    const db = harness.binding;
    const planDetails = async (query: string) =>
      (
        await db
          .prepare(`EXPLAIN QUERY PLAN ${query}`)
          .all<{ detail: string }>()
      ).results
        .map((row) => row.detail)
        .join("\n");

    expect(
      await planDetails(
        `SELECT
           COALESCE((SELECT MAX(updated_at) FROM bank_transactions), '') || '|' ||
           COALESCE((SELECT MAX(updated_at) FROM invoices), '') || '|' ||
           COALESCE((SELECT MAX(updated_at) FROM invoice_transaction_preferences), '')`,
      ),
    ).toEqual(
      expect.stringMatching(
        /idx_bank_transactions_updated_at[\s\S]*idx_invoices_updated_at[\s\S]*idx_invoice_transaction_preferences_updated_at/,
      ),
    );
    expect(
      await planDetails(
        "SELECT DISTINCT connector_id FROM investment_positions WHERE cost_basis IS NOT NULL",
      ),
    ).toContain("idx_investment_positions_cost_connectors");
  });
});

describe("每週排程的台北執行時間", () => {
  it.each([
    ["2026-10-08T21:59:00Z", [0, 1, 3, 5], "2026-10-08T22:00:00.000Z"],
    ["2026-10-08T22:00:00Z", [0, 1, 3, 5], "2026-10-10T22:00:00.000Z"],
    ["2026-10-10T22:00:00Z", [0, 1, 3, 5], "2026-10-11T22:00:00.000Z"],
    ["2026-10-09T22:00:00Z", [2, 4, 6], "2026-10-12T22:00:00.000Z"],
  ] as const)("%s 後只執行勾選的星期", (current, days, expected) => {
    expect(
      nextSyncRunAt(10080, "06:00", new Date(current), undefined, [...days]),
    ).toBe(expected);
  });
});
