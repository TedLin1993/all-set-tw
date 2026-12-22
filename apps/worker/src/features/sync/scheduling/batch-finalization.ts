import type { Env } from "../../../platform/env";
import { safelyRefreshBankResults } from "../../bank/service";
import { safelySendScheduledSyncSummary } from "../../notifications/service";
import { safeErrorMessage } from "../errors";
import {
  finalizeOpenDefaultScheduleBatch,
  findOpenDefaultScheduleBatchId,
} from "./batch-repository";

/** 所有成員都有結果時結案並推播；回傳是否由本次執行取得結案權。 */
export async function finalizeDefaultScheduleBatch(env: Env) {
  const summary = await finalizeOpenDefaultScheduleBatch(env.DB);
  if (!summary) return false;
  await safelySendScheduledSyncSummary(env, summary);
  return true;
}

/**
 * 電子發票與集保不經過 scheduler 串接，完成後另送只負責結案的訊息。
 * 送出失敗不影響已完成的同步，由下一次 Cron 結案。
 */
export async function safelyEnqueueBatchFinalization(env: Env) {
  try {
    await env.SYNC_QUEUE.send({ type: "finalize-scheduled-batch" });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "scheduled_batch_finalization_enqueue_failed",
        error: safeErrorMessage(error),
      }),
    );
  }
}

/** 預設批次進行中不逐一重算，由結案統一處理；讀取會即時計算，Cron 仍會補算。 */
export async function refreshBankResultsAfterQueue(db: D1Database) {
  const openBatchId = await findOpenDefaultScheduleBatchId(db).catch(
    () => null,
  );
  if (!openBatchId) await safelyRefreshBankResults(db);
}
