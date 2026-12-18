import {
  canUseRecurringSource,
  activityDateKey,
  recurringMatchDates,
  includesRecurringTransaction,
  type ManualRecurringInput,
  type RecurringExpensesResponse,
  type RecurringPeriodInput,
} from "@taiwan-fin-hub/shared";
import { getBankTransactionsByIds, getBankRange } from "../bank/service";
import { taipeiDay } from "../bank/stale-authorization";
import { getExchangeRates } from "../exchange-rates/service";
import { detectRecurring, recurringSummary, shiftMonth } from "./recurring";
import {
  beginRecurringSnapshot,
  listRecurringPeriods,
  writeRecurringPeriod,
  saveManualRecurring,
  finishRecurringSnapshot,
  listRecurringPreferences,
  listManualRecurring,
  readRecurringSnapshot,
} from "./repository";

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
  const month = today.slice(0, 7);
  const data = await getBankRange(db, {
    from: shiftMonth(month, -11) + "-01",
    to: shiftMonth(month, 1) + "-01",
  });
  const previous = snapshot.items ?? [];
  const items = detectRecurring(
    data,
    today,
    previous,
    previous.length > 1 ? await listRecurringPreferences(db) : {},
    await listRecurringPeriods(db),
  );
  const analyzedAt = new Date().toISOString();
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

export async function refreshRecurringAfterBatch(db: D1Database) {
  try {
    await recurringSnapshot(db, taipeiDay(new Date().toISOString())!, true);
  } catch {
    // 結案及推播不受分析失敗影響，保留上次成功結果。
    console.warn(
      JSON.stringify({ event: "recurring_snapshot_refresh_failed" }),
    );
  }
}

export async function getRecurringExpenses(
  db: D1Database,
  refresh = false,
): Promise<RecurringExpensesResponse> {
  const today = taipeiDay(new Date().toISOString())!;
  const { items, analyzedAt } = await recurringSnapshot(db, today, refresh);
  const [preferences, rates, manual, periods] = await Promise.all([
    listRecurringPreferences(db),
    getExchangeRates(db),
    listManualRecurring(db),
    listRecurringPeriods(db),
  ]);
  const values = Object.fromEntries(rates.map((r) => [r.currency, r.rateTwd]));
  return {
    today,
    analyzedAt,
    preferences,
    ...recurringSummary(items, preferences, values, today, manual, periods),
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

export async function decideRecurringPeriod(
  db: D1Database,
  input: RecurringPeriodInput,
) {
  const before = await readRecurringSnapshot(db);
  if (!before?.analyzedAt) return false;
  const summary = await getRecurringExpenses(db);
  const item = [...summary.active, ...summary.paused].find(
    (i) => i.key === input.key || (input.undo && i.mergedKey === input.key),
  );
  if (!item || item.sourceConflict) return false;
  if (input.undo) {
    if (
      item.lastDecision?.key !== input.key ||
      item.lastDecision.decisionId !== input.decisionId ||
      item.lastDecision.due !== input.due ||
      item.lastDecision.transactionId !== input.transactionId
    )
      return false;
  } else {
    if (item.matchOnly) return false;
    const [tx] = await getBankTransactionsByIds(db, [input.transactionId]);
    if (
      !tx ||
      !canUseRecurringSource(tx) ||
      tx.currency !== item.currency ||
      !(tx.authorizedAt || tx.postedDate) ||
      recurringMatchDates(
        item,
        activityDateKey({
          source: "bank",
          date: tx.authorizedAt || tx.postedDate || "",
          dateHasTime: true,
        }),
      ).due !== input.due ||
      [...summary.active, ...summary.paused, ...summary.excluded].some((i) =>
        includesRecurringTransaction(i, tx.id),
      )
    )
      return false;
  }
  return writeRecurringPeriod(db, input, before.token);
}
