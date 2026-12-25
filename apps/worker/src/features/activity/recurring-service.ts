import {
  canUseRecurringSource,
  includesRecurringTransaction,
  type ManualRecurringInput,
  type RecurringExpensesResponse,
} from "@taiwan-fin-hub/shared";
import { getBankTransactionsByIds, getBankRange } from "../bank/service";
import { taipeiDay } from "../bank/stale-authorization";
import { getExchangeRates } from "../exchange-rates/service";
import { listAiRecurringMerchants } from "../classification/ai-repository";
import {
  detectRecurring,
  findRecurringMerchants,
  recurringSummary,
  shiftMonth,
} from "./recurring";
import {
  beginRecurringSnapshot,
  saveManualRecurring,
  finishRecurringSnapshot,
  listRecurringPreferences,
  listManualRecurring,
  readRecurringSnapshot,
} from "./repository";

/** 辨識採用截至當月的 12 個月交易。 */
function getRecurringSourceData(db: D1Database, today: string) {
  const month = today.slice(0, 7);
  return getBankRange(db, {
    from: shiftMonth(month, -11) + "-01",
    to: shiftMonth(month, 1) + "-01",
  });
}

/** 已有規律扣款、但 AI 還沒判斷過的商家。 */
export async function listUnjudgedRecurringMerchants(
  db: D1Database,
  now: Date,
) {
  const today = taipeiDay(now.toISOString())!;
  const [data, judged] = await Promise.all([
    getRecurringSourceData(db, today),
    listAiRecurringMerchants(db),
  ]);
  return findRecurringMerchants(data, today).filter(
    (merchant) => !judged.has(merchant),
  );
}

async function recurringSnapshot(
  db: D1Database,
  today: string,
  refresh: boolean,
) {
  const persistLinks = refresh;
  if (!refresh) {
    const saved = await readRecurringSnapshot(db);
    // 舊快照沒有逐筆交易或帳戶識別碼，首次讀取時補建一次。
    if (
      saved?.items?.some(
        (item) =>
          !item.history[0]?.transactionId || !item.history[0]?.accountId,
      )
    )
      refresh = true;
    else if (saved?.items && saved.analyzedAt)
      return { items: saved.items, analyzedAt: saved.analyzedAt };
  }
  const snapshot = await beginRecurringSnapshot(db, persistLinks);
  if (!snapshot) throw new Error("無法建立定期支出快照。");
  if (!refresh && snapshot.items && snapshot.analyzedAt)
    return { items: snapshot.items, analyzedAt: snapshot.analyzedAt };
  // 在讀取前記錄，讀取期間新增的 AI 判斷才會視為尚未套用。
  const analyzedAt = new Date().toISOString();
  const [data, judgments] = await Promise.all([
    getRecurringSourceData(db, today),
    listAiRecurringMerchants(db),
  ]);
  const previous = snapshot.items ?? [];
  const items = detectRecurring(
    data,
    today,
    judgments,
    previous,
    previous.length ? await listRecurringPreferences(db) : {},
  );
  if (
    await finishRecurringSnapshot(
      db,
      snapshot.token,
      items,
      analyzedAt,
      persistLinks,
    )
  )
    return { items, analyzedAt };
  // 讀取補建的快照沒有寫入合併關係，不能當成主動分析成功。
  if (persistLinks) throw new Error("定期支出資料更新中，請重試。");
  const latest = await readRecurringSnapshot(db);
  if (
    latest?.items &&
    latest.analyzedAt &&
    latest.token !== snapshot.token &&
    latest.analyzedAt !== snapshot.analyzedAt
  )
    return { items: latest.items, analyzedAt: latest.analyzedAt };
  throw new Error("定期支出資料更新中，請重試。");
}

/** 批次結案或 AI 有新判斷後更新快照，回傳是否成功。 */
export async function safelyRefreshRecurring(db: D1Database) {
  try {
    await recurringSnapshot(db, taipeiDay(new Date().toISOString())!, true);
    return true;
  } catch {
    // 呼叫端的主要工作不受分析失敗影響，保留上次成功結果。
    console.warn(
      JSON.stringify({ event: "recurring_snapshot_refresh_failed" }),
    );
    return false;
  }
}

export async function getRecurringExpenses(
  db: D1Database,
  refresh = false,
): Promise<RecurringExpensesResponse> {
  const today = taipeiDay(new Date().toISOString())!;
  const { items, analyzedAt } = await recurringSnapshot(db, today, refresh);
  const [preferences, rates, manual] = await Promise.all([
    listRecurringPreferences(db),
    getExchangeRates(db),
    listManualRecurring(db),
  ]);
  const values = Object.fromEntries(rates.map((r) => [r.currency, r.rateTwd]));
  return {
    today,
    analyzedAt,
    preferences,
    ...recurringSummary(items, preferences, values, today, manual),
  };
}

export async function createManualRecurring(
  db: D1Database,
  input: ManualRecurringInput,
) {
  if (!input.transactionId) return saveManualRecurring(db, input);
  await recurringSnapshot(db, taipeiDay(new Date().toISOString())!, false);
  const [rows, snapshot] = await Promise.all([
    getBankTransactionsByIds(db, [input.transactionId]),
    readRecurringSnapshot(db),
  ]);
  const tx = rows[0];
  if (
    !tx ||
    tx.accountId !== input.accountId ||
    !snapshot?.analyzedAt ||
    !canUseRecurringSource(tx) ||
    !(tx.authorizedAt || tx.postedDate)
  )
    return null;
  if (
    snapshot?.items?.some((item) => includesRecurringTransaction(item, tx.id))
  )
    return null;
  return saveManualRecurring(db, input, undefined, {
    currency: tx.currency,
    amount: tx.amount,
    status: tx.status,
    token: snapshot.token,
  });
}
