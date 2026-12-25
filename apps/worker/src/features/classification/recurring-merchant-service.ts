import type { Env } from "../../platform/env";
import {
  listUnjudgedRecurringMerchants,
  safelyRefreshRecurring,
} from "../activity/recurring-service";
import { sanitizeDatabaseError } from "../../db";
import { findOpenDefaultScheduleBatchId } from "../sync/scheduling/batch-repository";
import { isAiQuotaExceededError, isTransientAiError } from "./ai-classifier";
import {
  AI_CLASSIFICATION_CALLS_PER_INVOCATION,
  AI_CLASSIFICATION_DAILY_CALL_LIMIT,
  type AiClassificationRunResult,
} from "./ai-service";
import {
  addAiClassificationQuotaUse,
  getAiClassificationSettings,
  hasUnappliedRecurringMerchants,
  readRecurringMerchantWatermark,
  saveRecurringMerchantWatermark,
  upsertAiRecurringMerchant,
} from "./ai-repository";
import {
  AI_RECURRING_MERCHANT_MODEL,
  buildRecurringMerchantRequest,
  readRecurringMerchantAnswer,
  type AiRecurringMerchantAnswer,
} from "./recurring-merchant-classifier";

/** Calls left today, out of the daily limit shared with AI classification. */
function callsLeftToday(
  row: Awaited<ReturnType<typeof getAiClassificationSettings>>,
  day: string,
) {
  const used = row.quotaDay === day ? row.quotaUsed : 0;
  return Math.max(0, AI_CLASSIFICATION_DAILY_CALL_LIMIT - used);
}

export async function enqueueRecurringMerchants(env: Env, delaySeconds = 0) {
  const message = { type: "judge-recurring-merchants" } as const;
  if (delaySeconds > 0) await env.SYNC_QUEUE.send(message, { delaySeconds });
  else await env.SYNC_QUEUE.send(message);
}

/**
 * Called by every Cron tick, whether or not AI classification is enabled:
 * queues a run once transactions changed since the last completed one. Waits
 * for an open batch, because reads recompute every result until it closes.
 */
export async function safelyKickRecurringMerchants(env: Env, now = new Date()) {
  try {
    const row = await getAiClassificationSettings(env.DB);
    if (callsLeftToday(row, now.toISOString().slice(0, 10)) === 0) return;
    const watermark = await readRecurringMerchantWatermark(env.DB);
    if (!watermark || watermark === row.merchantWatermark) return;
    if (await findOpenDefaultScheduleBatchId(env.DB)) return;
    await enqueueRecurringMerchants(env);
  } catch (error) {
    const safeError = sanitizeDatabaseError(error);
    console.error(
      JSON.stringify({
        event: "ai_recurring_merchants_kick_failed",
        message:
          safeError instanceof Error ? safeError.message : String(safeError),
      }),
    );
  }
}

/**
 * Asks about merchants with regular charges that were never judged. Each
 * merchant is sent once, as its normalized name only. Judging and refreshing
 * the recurring expenses both read a year of transactions, so they take
 * separate messages. The watermark is saved only when the run completes, so the
 * Cron tick starts an interrupted one again.
 */
export async function processRecurringMerchants(
  env: Env,
  now = new Date(),
): Promise<AiClassificationRunResult> {
  if (await findOpenDefaultScheduleBatchId(env.DB)) return { status: "paused" };
  // Before the quota check, so answers already stored show up the same day.
  if (await hasUnappliedRecurringMerchants(env.DB))
    return {
      status: (await safelyRefreshRecurring(env.DB)) ? "continue" : "paused",
    };
  const day = now.toISOString().slice(0, 10);
  const callsLeft = callsLeftToday(
    await getAiClassificationSettings(env.DB),
    day,
  );
  if (callsLeft === 0) return { status: "paused" };
  // Read before the transactions, so a sync during the run is not missed.
  const watermark = await readRecurringMerchantWatermark(env.DB);
  const merchants = await listUnjudgedRecurringMerchants(env.DB, now);
  const batch = merchants.slice(
    0,
    Math.min(AI_CLASSIFICATION_CALLS_PER_INVOCATION, callsLeft),
  );
  let calls = 0;
  let saved = 0;
  let interrupted = false;
  for (const merchant of batch) {
    calls += 1;
    let answer: AiRecurringMerchantAnswer;
    try {
      answer = readRecurringMerchantAnswer(
        await env.AI.run(
          AI_RECURRING_MERCHANT_MODEL as Parameters<Ai["run"]>[0],
          buildRecurringMerchantRequest(merchant) as never,
        ),
      );
    } catch (error) {
      if (isAiQuotaExceededError(error)) {
        // The account's free allocation is used up: stop until the next day.
        calls = callsLeft;
        interrupted = true;
        break;
      }
      if (isTransientAiError(error)) {
        interrupted = true;
        break;
      }
      // Not stored, so the run after the next sync asks again.
      console.error(
        JSON.stringify({
          event: "ai_recurring_merchant_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      continue;
    }
    await upsertAiRecurringMerchant(env.DB, {
      merchant,
      ...answer,
      model: AI_RECURRING_MERCHANT_MODEL,
    });
    saved += 1;
  }
  if (calls > 0) await addAiClassificationQuotaUse(env.DB, day, calls);
  // The next message applies the new answers, then judges what is left.
  if (saved > 0) return { status: "continue" };
  if (interrupted) return { status: "paused" };
  await saveRecurringMerchantWatermark(env.DB, watermark);
  return { status: "done" };
}
