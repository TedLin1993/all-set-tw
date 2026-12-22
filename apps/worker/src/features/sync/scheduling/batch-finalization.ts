import type { Env } from "../../../platform/env";
import { refreshRecurringAfterBatch } from "../../activity/recurring-service";
import { safelyRefreshBankResults } from "../../bank/service";
import { safelySendScheduledSyncSummary } from "../../notifications/service";
import { safeErrorMessage } from "../errors";
import {
  finalizeOpenDefaultScheduleBatch,
  findOpenDefaultScheduleBatchId,
} from "./batch-repository";

/** 所有成員都有結果時結案、推播並更新計算結果；回傳是否由本次執行取得結案權。 */
export async function finalizeDefaultScheduleBatch(env: Env) {
  const summary = await finalizeOpenDefaultScheduleBatch(env.DB);
  if (!summary) return false;
  // 批次關閉後不會再次結案，先推播，避免後面的重算超限時漏送。
  await safelySendScheduledSyncSummary(env, summary);
  // 先發布整輪的交易計算結果，定期支出分析才能直接讀取，不必再算一次。
  await safelyRefreshBankResults(env.DB);
  await refreshRecurringAfterBatch(env.DB);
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
