import type { ConnectorId, SyncErrorCode } from "@taiwan-fin-hub/shared";
import {
  acquireSyncJobLock,
  markManualSyncFailure,
  releaseSyncJobLock,
} from "../../db";
import type { Env } from "../../platform/env";
import { syncFailureInput } from "./error-response";
import { SyncAlreadyRunningError } from "./errors";
import { createSyncExecution, type SyncEnv } from "./execution";
import { canonicalSyncLockRowId, CHALLENGE_LOCK_LEASE_MS } from "./lock";
import { SYNC_SCOPE_ALL } from "./types";

/**
 * 手動前置連線／驗證碼取得共用的鎖、期限與失敗紀錄。
 * 失敗時更新 `last_run_at` 與失敗原因，但保留既有的 `needs_user_action` 保護，
 * 避免尚未完成連線或驗證的來源被排程提前重新挑選。
 */
export async function withManualChallengeLock<T>(
  env: Env,
  connectorId: ConnectorId,
  task: (env: SyncEnv) => Promise<T>,
  options: {
    recordFailure?: boolean;
    fallbackErrorCode?: SyncErrorCode;
  } = {},
): Promise<T> {
  const runId = crypto.randomUUID();
  const lockRowId = canonicalSyncLockRowId(connectorId);
  const locked = await acquireSyncJobLock(env.DB, {
    lockRowId,
    scope: SYNC_SCOPE_ALL,
    trigger: "manual",
    runId,
    leaseMs: CHALLENGE_LOCK_LEASE_MS,
  });
  if (!locked) throw new SyncAlreadyRunningError(connectorId);

  const execution = createSyncExecution(
    env,
    { lockRowId, runId },
    { deadline: Date.now() + CHALLENGE_LOCK_LEASE_MS },
  );
  try {
    return await execution.run(task);
  } catch (error) {
    if (options.recordFailure ?? true) {
      const failure = syncFailureInput(error);
      await markManualSyncFailure(
        env.DB,
        connectorId,
        SYNC_SCOPE_ALL,
        options.fallbackErrorCode && failure.errorCode === "SYNC_FAILED"
          ? { ...failure, errorCode: options.fallbackErrorCode }
          : failure,
        runId,
        { preserveNeedsUserAction: true },
      );
    }
    throw error;
  } finally {
    execution.stop();
    await releaseSyncJobLock(env.DB, lockRowId, runId);
  }
}
