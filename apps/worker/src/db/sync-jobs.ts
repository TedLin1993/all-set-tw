import {
  and,
  asc,
  eq,
  exists,
  gt,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import type { SyncErrorCode } from "@taiwan-fin-hub/shared";
import { createDrizzle } from "./client";
import { sanitizeDatabaseError } from "./errors";
import { syncJobs, connectorSettings, syncScheduleSettings } from "./schema";

export type SyncTrigger = "manual" | "scheduled";
export type SyncStatus = "success" | "failed" | "needs_user_action";
export type SyncScheduleMode = "inherit" | "custom";

export type SyncLockOwner = { lockRowId: string; runId: string };

export function syncLockGuardStatement(
  db: Pick<D1Database, "prepare">,
  owner: SyncLockOwner,
  chunk?: { connectorId: "einvoice" | "tdcc"; owner: string | null },
) {
  const now = new Date().toISOString();
  const chunkGuard = chunk
    ? chunk.owner === null
      ? chunk.connectorId === "einvoice"
        ? " AND EXISTS (SELECT 1 FROM einvoice_sync_runs WHERE id = ? AND status IN ('queued', 'initializing', 'processing') AND (chunk_lease_owner IS NULL OR chunk_lease_expires_at IS NULL OR chunk_lease_expires_at <= ?))"
        : " AND EXISTS (SELECT 1 FROM tdcc_sync_runs WHERE id = ? AND status IN ('queued', 'initializing', 'processing', 'promoting') AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?))"
      : chunk.connectorId === "einvoice"
        ? " AND EXISTS (SELECT 1 FROM einvoice_sync_runs WHERE id = ? AND chunk_lease_owner = ? AND chunk_lease_expires_at > ? AND status IN ('queued', 'initializing', 'processing'))"
        : " AND EXISTS (SELECT 1 FROM tdcc_sync_runs WHERE id = ? AND lease_owner = ? AND lease_expires_at > ? AND status IN ('queued', 'initializing', 'processing', 'promoting'))"
    : "";
  // 與既有 settings guard 相同：失鎖時用無效 JSON 中止整個 D1 batch，
  // 保證 owner 檢查與金融資料／cursor 寫入位於同一個 transaction。
  return db
    .prepare(
      `SELECT CASE WHEN EXISTS (
    SELECT 1 FROM sync_jobs WHERE id = ? AND locked_by = ? AND locked_until > ?
  )${chunkGuard} THEN 1 ELSE json('sync lock lost') END AS valid`,
    )
    .bind(
      owner.lockRowId,
      owner.runId,
      now,
      ...(chunk
        ? chunk.owner === null
          ? [owner.runId, now]
          : [owner.runId, chunk.owner, now]
        : []),
    );
}

function syncOwnerCondition(job: SyncJobRow, runId: string, now?: string) {
  return sql`EXISTS (SELECT 1 FROM sync_jobs AS owner
    WHERE owner.id = ${`${job.connector_id}:all`} AND owner.locked_by = ${runId}
    ${now ? sql`AND owner.locked_until > ${now}` : sql``})`;
}

export interface SyncJobRow<TConnectorId extends string = string> {
  id: string;
  connector_id: TConnectorId;
  scope: string;
  enabled: number;
  interval_minutes: number;
  next_run_at: string;
  schedule_mode: SyncScheduleMode;
  preferred_time: string;
  preferred_weekday: number;
  preferred_weekdays: number[];
  locked_until: string | null;
  locked_by: string | null;
  lock_trigger: SyncTrigger | null;
  lock_scope: string | null;
  last_run_at: string | null;
  last_success_at: string | null;
  last_status: SyncStatus | null;
  last_error: string | null;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
}

export const syncJobConfiguredJoin = eq(
  connectorSettings.connectorId,
  syncJobs.connectorId,
);

export const syncJobConfiguredSelection = sql<number>`CASE WHEN ${connectorSettings.connectorId} IS NOT NULL THEN 1 ELSE 0 END`;

export function hasConnectorSettings(db: ReturnType<typeof createDrizzle>) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(connectorSettings)
      .where(syncJobConfiguredJoin),
  );
}

/**
 * 繼承工作一律以預設排程計算；工作列上的排程欄位可能是建立時的舊預設值。
 */
function effectiveScheduleValue(own: SQLWrapper, inherited: SQLWrapper) {
  return sql`CASE WHEN ${syncJobs.scheduleMode} = 'inherit' THEN COALESCE((
    SELECT ${inherited} FROM ${syncScheduleSettings}
    WHERE ${syncScheduleSettings.id} = 'default'
  ), ${own}) ELSE ${own} END`;
}

export const syncJobSelection = {
  id: syncJobs.id,
  connector_id: syncJobs.connectorId,
  scope: syncJobs.scope,
  enabled: syncJobs.enabled,
  interval_minutes: effectiveScheduleValue(
    syncJobs.intervalMinutes,
    syncScheduleSettings.intervalMinutes,
  ).mapWith(syncJobs.intervalMinutes),
  next_run_at: syncJobs.nextRunAt,
  schedule_mode: sql<SyncJobRow["schedule_mode"]>`${syncJobs.scheduleMode}`,
  preferred_time: effectiveScheduleValue(
    syncJobs.preferredTime,
    syncScheduleSettings.preferredTime,
  ).mapWith(syncJobs.preferredTime),
  preferred_weekday: effectiveScheduleValue(
    syncJobs.preferredWeekday,
    syncScheduleSettings.preferredWeekday,
  ).mapWith(syncJobs.preferredWeekday),
  preferred_weekdays: effectiveScheduleValue(
    sql`COALESCE(${syncJobs.preferredWeekdays}, json_array(${syncJobs.preferredWeekday}))`,
    sql`COALESCE(${syncScheduleSettings.preferredWeekdays}, json_array(${syncScheduleSettings.preferredWeekday}))`,
  ).mapWith(syncJobs.preferredWeekdays),
  locked_until: syncJobs.lockedUntil,
  locked_by: syncJobs.lockedBy,
  lock_trigger: sql<SyncJobRow["lock_trigger"]>`${syncJobs.lockTrigger}`,
  lock_scope: syncJobs.lockScope,
  last_run_at: syncJobs.lastRunAt,
  last_success_at: syncJobs.lastSuccessAt,
  last_status: sql<SyncJobRow["last_status"]>`${syncJobs.lastStatus}`,
  last_error: syncJobs.lastError,
  last_error_code: syncJobs.lastErrorCode,
  created_at: syncJobs.createdAt,
  updated_at: syncJobs.updatedAt,
};

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function nextSyncRunAt(
  intervalMinutes: number,
  preferredTime: string,
  now = new Date(),
  _anchor?: string,
  preferredWeekdays = [1],
) {
  if (intervalMinutes < 1440) {
    return new Date(now.getTime() + intervalMinutes * 60_000).toISOString();
  }

  const match = /^(\d{2}):(\d{2})$/.exec(preferredTime);
  if (!match)
    return new Date(now.getTime() + intervalMinutes * 60_000).toISOString();
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    return new Date(now.getTime() + intervalMinutes * 60_000).toISOString();
  }

  const taipeiNow = new Date(now.getTime() + TAIPEI_OFFSET_MS);
  let candidate =
    Date.UTC(
      taipeiNow.getUTCFullYear(),
      taipeiNow.getUTCMonth(),
      taipeiNow.getUTCDate(),
      hours,
      minutes,
    ) - TAIPEI_OFFSET_MS;

  if (intervalMinutes === 10080) {
    candidate = Math.min(
      ...preferredWeekdays.map((day) => {
        let next =
          candidate + ((day - taipeiNow.getUTCDay() + 7) % 7) * 86_400_000;
        if (next <= now.getTime()) next += 7 * 86_400_000;
        return next;
      }),
    );
  } else if (candidate <= now.getTime()) {
    candidate += 86_400_000;
  }
  return new Date(candidate).toISOString();
}

export async function findNextDueSyncJob<TConnectorId extends string>(
  db: D1Database,
  now = new Date(),
  scheduleMode?: SyncScheduleMode,
) {
  const row = await createDrizzle(db)
    .select(syncJobSelection)
    .from(syncJobs)
    .where(
      and(
        eq(syncJobs.enabled, 1),
        hasConnectorSettings(createDrizzle(db)),
        or(
          isNull(syncJobs.lastStatus),
          ne(syncJobs.lastStatus, "needs_user_action"),
        ),
        lte(syncJobs.nextRunAt, now.toISOString()),
        or(
          isNull(syncJobs.lockedUntil),
          lt(syncJobs.lockedUntil, now.toISOString()),
        ),
        scheduleMode === undefined
          ? undefined
          : eq(syncJobs.scheduleMode, scheduleMode),
      ),
    )
    .orderBy(asc(syncJobs.nextRunAt), asc(syncJobs.id))
    .limit(1)
    .get()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  return (row as SyncJobRow<TConnectorId> | undefined) ?? null;
}

export async function acquireSyncJobLock(
  db: D1Database,
  input: {
    lockRowId: string;
    scope: string;
    trigger: SyncTrigger;
    runId: string;
    leaseMs: number;
  },
) {
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + input.leaseMs).toISOString();
  const result = await createDrizzle(db)
    .update(syncJobs)
    .set({
      lockedBy: input.runId,
      lockedUntil,
      lockTrigger: input.trigger,
      lockScope: input.scope,
      lockPhase: null,
      updatedAt: now.toISOString(),
    })
    .where(
      and(
        eq(syncJobs.id, input.lockRowId),
        or(
          isNull(syncJobs.lockedUntil),
          lt(syncJobs.lockedUntil, now.toISOString()),
        ),
      ),
    )
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  return result.meta.changes === 1;
}

export async function renewSyncJobLock(
  db: D1Database,
  input: { lockRowId: string; runId: string; leaseMs: number },
) {
  const now = new Date();
  const result = await createDrizzle(db)
    .update(syncJobs)
    .set({
      lockedUntil: new Date(now.getTime() + input.leaseMs).toISOString(),
      updatedAt: now.toISOString(),
    })
    .where(
      and(
        eq(syncJobs.id, input.lockRowId),
        eq(syncJobs.lockedBy, input.runId),
        gt(syncJobs.lockedUntil, now.toISOString()),
      ),
    )
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  return result.meta.changes === 1;
}

export async function releaseSyncJobLock(
  db: D1Database,
  lockRowId: string,
  runId: string,
) {
  await createDrizzle(db)
    .update(syncJobs)
    .set({
      lockedBy: null,
      lockedUntil: null,
      lockTrigger: null,
      lockScope: null,
      lockPhase: null,
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(syncJobs.id, lockRowId), eq(syncJobs.lockedBy, runId)))
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
}

/** 只更新仍持有有效鎖的 owner；鎖釋放後遲到的進度不會覆寫。 */
export async function updateSyncJobLockPhase(
  db: D1Database,
  input: { lockRowId: string; runId: string; phase: string },
) {
  const now = new Date().toISOString();
  await createDrizzle(db)
    .update(syncJobs)
    .set({ lockPhase: input.phase, updatedAt: now })
    .where(
      and(
        eq(syncJobs.id, input.lockRowId),
        eq(syncJobs.lockedBy, input.runId),
        gt(syncJobs.lockedUntil, now),
      ),
    )
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
}

export async function completeSyncJob(
  db: D1Database,
  job: SyncJobRow,
  runId: string,
) {
  const now = new Date();
  const nextRunAt = nextSyncRunAt(
    job.interval_minutes,
    job.preferred_time,
    now,
    job.next_run_at,
    job.preferred_weekdays,
  );
  const result = await createDrizzle(db)
    .update(syncJobs)
    .set({
      enabled: sql`CASE WHEN ${syncJobs.lastSuccessAt} IS NULL THEN 1 ELSE ${syncJobs.enabled} END`,
      lastStatus: "success",
      lastError: null,
      lastErrorCode: null,
      lastRunAt: now.toISOString(),
      lastSuccessAt: now.toISOString(),
      nextRunAt,
      updatedAt: now.toISOString(),
    })
    .where(
      and(
        eq(syncJobs.id, job.id),
        syncOwnerCondition(job, runId, now.toISOString()),
      ),
    )
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  return result.meta.changes === 1;
}

export type SyncFailureInput = {
  status: SyncStatus;
  errorMessage: string;
  errorCode?: SyncErrorCode | null;
};

export async function failSyncJob(
  db: D1Database,
  job: SyncJobRow,
  input: SyncFailureInput,
  runId: string,
) {
  const now = new Date();
  const nextRunAt =
    input.status === "failed"
      ? nextSyncRunAt(
          job.interval_minutes,
          job.preferred_time,
          now,
          job.next_run_at,
          job.preferred_weekdays,
        )
      : job.next_run_at;
  const result = await createDrizzle(db)
    .update(syncJobs)
    .set({
      lastStatus: input.status,
      lastError: input.errorMessage,
      lastErrorCode: input.errorCode ?? null,
      lastRunAt: now.toISOString(),
      nextRunAt,
      updatedAt: now.toISOString(),
    })
    .where(and(eq(syncJobs.id, job.id), syncOwnerCondition(job, runId)))
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  return result.meta.changes === 1;
}

/**
 * 手動同步以 `failed` 結案時，將已過期的 `next_run_at` 推進到下一個排程時段。
 *
 * `needs_user_action` 期間 scheduler 不挑選此工作，`next_run_at` 會停在過去；
 * 手動失敗或中斷把狀態改成 `failed` 後，若保留過期時間，下一次 tick 會立刻視為到期，
 * 並觸發整輪預設排程。未過期的到期時間保留，手動失敗不延後原本的排程；
 * `needs_user_action` 仍不被挑選，維持原值。
 */
export function nextRunAtAfterManualFailure(
  job: Pick<
    SyncJobRow,
    "interval_minutes" | "preferred_time" | "next_run_at" | "preferred_weekdays"
  >,
  status: SyncStatus,
  now = new Date(),
) {
  if (status !== "failed" || Date.parse(job.next_run_at) > now.getTime()) {
    return job.next_run_at;
  }
  return nextSyncRunAt(
    job.interval_minutes,
    job.preferred_time,
    now,
    job.next_run_at,
    job.preferred_weekdays,
  );
}

export async function markManualSyncSuccess(
  db: D1Database,
  connectorId: string,
  scope: string,
  runId: string,
) {
  const jobId = `${connectorId}:${scope}`;
  const job = await createDrizzle(db)
    .select(syncJobSelection)
    .from(syncJobs)
    .where(eq(syncJobs.id, jobId))
    .limit(1)
    .get()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  if (!job) return;

  return completeSyncJob(db, job, runId);
}

// 這兩類短效 OTP 依 last_run_at 計算有效倒數；重取驗證碼失敗時不得保留原代碼以免復活舊倒數。
const TRANSIENT_OTP_ERROR_CODES = new Set<string>([
  "MEGABANK_SMS_OTP_REQUIRED",
  "FUBON_OTP_REQUIRED",
]);

export async function markManualSyncFailure(
  db: D1Database,
  connectorId: string,
  scope: string,
  input: SyncFailureInput,
  runId: string,
  options: { preserveNeedsUserAction?: boolean } = {},
) {
  const now = new Date();
  const nowIso = now.toISOString();
  const jobId = `${connectorId}:${scope}`;
  const job = await createDrizzle(db)
    .select(syncJobSelection)
    .from(syncJobs)
    .where(eq(syncJobs.id, jobId))
    .limit(1)
    .get()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
  const preservingNeedsUserAction =
    Boolean(options.preserveNeedsUserAction) &&
    job?.last_status === "needs_user_action" &&
    input.status !== "needs_user_action";
  const effectiveStatus: SyncStatus = preservingNeedsUserAction
    ? "needs_user_action"
    : input.status;
  const effectiveErrorCode =
    preservingNeedsUserAction &&
    job?.last_error_code &&
    !TRANSIENT_OTP_ERROR_CODES.has(job.last_error_code)
      ? job.last_error_code
      : (input.errorCode ?? null);
  const nextRunAt = job
    ? nextRunAtAfterManualFailure(job, effectiveStatus, now)
    : undefined;
  await createDrizzle(db)
    .update(syncJobs)
    .set({
      lastStatus: effectiveStatus,
      lastError: input.errorMessage,
      lastErrorCode: effectiveErrorCode,
      lastRunAt: nowIso,
      // 讀取後排程可能被改成未來時間；只覆寫仍過期的值。
      ...(nextRunAt && nextRunAt !== job?.next_run_at
        ? {
            nextRunAt: sql`CASE WHEN ${syncJobs.nextRunAt} <= ${nowIso} THEN ${nextRunAt} ELSE ${syncJobs.nextRunAt} END`,
          }
        : {}),
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(syncJobs.id, jobId),
        sql`EXISTS (SELECT 1 FROM sync_jobs AS owner WHERE owner.id = ${`${connectorId}:all`} AND owner.locked_by = ${runId})`,
      ),
    )
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
}
