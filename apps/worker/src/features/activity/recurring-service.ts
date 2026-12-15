import type { RecurringExpensesResponse } from "@taiwan-fin-hub/shared";
import { getBankRange } from "../bank/service";
import { taipeiDay } from "../bank/stale-authorization";
import { getExchangeRates } from "../exchange-rates/service";
import { detectRecurring, recurringSummary, shiftMonth } from "./recurring";
import {
  beginRecurringSnapshot,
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
  if (!refresh) {
    const saved = await readRecurringSnapshot(db);
    if (saved?.items && saved.analyzedAt)
      return { items: saved.items, analyzedAt: saved.analyzedAt };
  }
  const snapshot = await beginRecurringSnapshot(db, refresh);
  if (!snapshot) throw new Error("無法建立定期支出快照。");
  if (!refresh && snapshot.items && snapshot.analyzedAt)
    return { items: snapshot.items, analyzedAt: snapshot.analyzedAt };
  const month = today.slice(0, 7);
  const data = await getBankRange(db, {
    from: shiftMonth(month, -11) + "-01",
    to: shiftMonth(month, 1) + "-01",
  });
  const items = detectRecurring(data, today, snapshot.items ?? []);
  const analyzedAt = new Date().toISOString();
  if (await finishRecurringSnapshot(db, snapshot.token, items, analyzedAt))
    return { items, analyzedAt };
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
