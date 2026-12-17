import {
  shiftRecurringMonth as shiftMonth,
  recurringDue as due,
  recurringDay as dayOf,
  nextRecurringDue as nextDue,
  includesRecurringTransaction,
  type ManualRecurringInput,
  type RecurringPreference,
  type RecurringPreferences,
  type BankDataResponse as BankData,
  type BankTransactionResponse as BankTransactionRow,
  type RecurringExpense,
  activityDateKey,
  deduplicateBankTransactions,
  MANUAL_CONNECTOR_ID,
} from "@taiwan-fin-hub/shared";

type Charge = RecurringExpense["history"][number];

export { shiftMonth };
function identity(t: BankTransactionRow) {
  const description = (
    t.description?.trim() ||
    t.counterparty?.trim() ||
    ""
  ).normalize("NFKC");
  const transfer =
    /轉出|轉帳|匯款|匯出/.test(description) ||
    t.classification?.categoryId === "transfer";
  // 轉帳摘要可能夾有每次都不同的流水號，取穩定的收款對象。
  const recipient =
    description.match(/\*{2,}\d{4}(?!\d)/g)?.at(-1) || t.counterparty?.trim();
  const name = transfer && recipient ? "轉帳 · " + recipient : description;
  const merchant = name
    .toUpperCase()
    .replace(/([A-Z.])[AO](?:\d{4}\b|\*{4}\d{4}).*$/, "$1")
    .replace(/\.COM[A-Z]+(?:\s+[A-Z]{1,3})?$/, ".COM")
    .replace(/(\bSUB)[A-Z]{4,}$/, "$1")
    .replace(/\s+\d{6,}$/, "")
    .replace(/\s+/g, " ");
  if (
    !merchant ||
    /^(?:轉帳|轉出|匯款|扣款|刷卡|消費|信用卡消費|自動扣繳)$/.test(merchant)
  )
    return;
  return {
    name,
    transfer,
    key: JSON.stringify([t.accountId, t.currency, merchant]),
  };
}

function median(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// 每期只採一筆。允許一次缺月，但不讓密集消費中碰巧同日的三筆成為訂閱。
function schedule(rows: Charge[]) {
  for (const interval of [1, 2, 3]) {
    // 交易由新到舊。中間空了完整三期時，只用恢復扣款後的紀錄判斷這個週期。
    const byMonth = new Map<string, Charge[]>();
    const days: number[] = [];
    let previousMonth = "";
    for (const r of rows) {
      const month = r.date.slice(0, 7);
      if (previousMonth && month < shiftMonth(previousMonth, -3 * interval))
        break;
      previousMonth = month;
      const bucket = byMonth.get(month) ?? [];
      bucket.push(r);
      byMonth.set(month, bucket);
      days.push(dayOf(r.date));
    }
    if (byMonth.size < 3 || days.length > byMonth.size * 2) continue;
    const day = median(days);
    const history: Charge[] = [];
    const additionalCharges: Charge[] = [];
    let misses = 0;
    for (let offset = 0; offset < 12; offset += interval) {
      const month = shiftMonth(rows[0].date.slice(0, 7), -offset);
      const target = dayOf(due(month, day));
      const near = (byMonth.get(month) ?? []).filter(
        (r) => Math.abs(dayOf(r.date) - target) <= 3,
      );
      if (!near.length) {
        if (!offset || ++misses > 1) break;
        continue;
      }
      const [first, ...others] = near.sort(
        (a, b) =>
          Number(a.pending) - Number(b.pending) ||
          Math.abs(dayOf(a.date) - target) - Math.abs(dayOf(b.date) - target),
      );
      additionalCharges.push(...others);
      history.push(first);
    }
    if (
      history.length < 3 ||
      history.length < byMonth.size * 0.75 ||
      history.filter((r) => !r.pending).length < 2
    )
      continue;
    const amounts = history.map((r) => r.amount);
    const typical = median(amounts);
    const fixed = amounts.every((n) => n === typical);
    const priceChanged =
      !fixed &&
      !history[0].pending &&
      amounts.slice(1, 4).every((n) => n === amounts[1]) &&
      amounts[0] !== amounts[1];
    if (
      !fixed &&
      !priceChanged &&
      amounts.some((n) => Math.abs(n - typical) > typical * 0.4)
    )
      continue;
    // 最近已連續三期維持新價格時，以新價推算，不混入舊方案。
    const variable =
      !priceChanged && !amounts.slice(0, 3).every((n) => n === amounts[0]);
    const sample = amounts.slice(0, 4);
    const amount = variable
      ? sample.reduce((a, b) => a + b, 0) / sample.length
      : amounts[0];
    return {
      interval,
      day,
      history,
      amount,
      variable,
      priceChanged,
      duplicate: additionalCharges.length > 0,
      additionalCharges,
    };
  }
}

// 代收商可能同時收取數個方案，也可能夾雜單次購買。只有不同
// 金額的扣款在同月份並存時才拆分，避免把單一服務調價算成兩項。
function schedules(rows: Charge[]) {
  const months = new Set(rows.map((r) => r.date.slice(0, 7)));
  if (months.size < 3 || rows.length > months.size * 3) return [];
  const byAmount = new Map<number, Charge[]>();
  for (const row of rows) {
    const bucket = byAmount.get(row.amount) ?? [];
    bucket.push(row);
    byAmount.set(row.amount, bucket);
  }
  const full = schedule(rows);
  if (byAmount.size === 1 || rows.length === months.size)
    return full ? [full] : [];
  const plans = Array.from(byAmount.values())
    .map(schedule)
    .filter((plan) => plan != null);
  const planMonths = plans.flatMap((plan) =>
    plan.history.map((r) => r.date.slice(0, 7)),
  );
  if (new Set(planMonths).size < planMonths.length) return plans;
  if (full) return [full];
  return plans.length === 1 && plans[0].history.length >= months.size * 0.75
    ? plans
    : [];
}

export function detectRecurring(
  data: BankData,
  today: string,
  previous: RecurringExpense[] = [],
) {
  const previousByKey = new Map(previous.map((item) => [item.key, item]));
  const groups = new Map<
    string,
    {
      name: string;
      transfer: boolean;
      transaction: BankTransactionRow;
      rows: Charge[];
    }
  >();
  const observed = new Map(
    data.accounts.map((a) => [
      a.id,
      activityDateKey({
        source: "bank",
        date: a.transactionsUnavailableReason ? "" : (a.asOfAt ?? ""),
        dateHasTime: true,
      }),
    ]),
  );
  for (const t of deduplicateBankTransactions(data.transactions)) {
    const date = activityDateKey({
      source: "bank",
      date: t.authorizedAt || t.postedDate || "",
      dateHasTime: true,
    });
    if (!date || date > today) continue;
    if (t.status === "posted" && date > (observed.get(t.accountId) ?? ""))
      observed.set(t.accountId, date);
    if (
      t.amount >= 0 ||
      t.excludedFromCalculation ||
      t.stalePending ||
      t.transferPeerId ||
      t.connectorId === MANUAL_CONNECTOR_ID ||
      t.classification?.refund ||
      ["fee", "investment"].includes(t.classification?.categoryId ?? "") ||
      /手續費|國外交易服務費|分期|卡費|提款|ATM現金/.test(t.description ?? "")
    )
      continue;
    const id = identity(t);
    if (!id) continue;
    const group = groups.get(id.key) ?? {
      ...id,
      transaction: t,
      rows: [] as Charge[],
    };
    group.rows.push({
      transactionId: t.id,
      date,
      amount: -t.amount,
      pending: t.status === "pending",
    });
    groups.set(id.key, group);
  }
  const result: RecurringExpense[] = [];
  for (const [key, { rows, transaction: t, transfer, name }] of groups) {
    rows.sort((a, b) => b.date.localeCompare(a.date));
    const plans = schedules(rows);
    // 拆成並存方案時，原方案沿用基本鍵。若先前混入另一方案的扣款，
    // 以重疊的扣款紀錄辨認原方案，避免由輸入順序決定追蹤設定歸屬。
    const original = previousByKey.get(key);
    let basePlan = plans.length === 1 ? plans[0] : undefined;
    if (original && plans.length > 1) {
      let best = 0;
      for (const plan of plans) {
        if (previousByKey.has(key + ":" + plan.amount)) continue;
        const overlap = plan.history.filter((row) =>
          original.history.some(
            (old) => old.date === row.date && old.amount === row.amount,
          ),
        ).length;
        // 重疊筆數相同時優先採用原金額；仍無法區分就不套用原設定。
        const score = overlap * 2 + Number(plan.amount === original.amount);
        if (score > best) {
          best = score;
          basePlan = plan;
        } else if (score === best) {
          basePlan = undefined;
        }
      }
    }
    // 同時受分析日與帳戶實際資料範圍限制，避免同步延遲被當成漏扣。
    const observedThrough = Math.min(
      Date.parse(today),
      Date.parse(observed.get(t.accountId) ?? ""),
    );
    for (const match of plans) {
      const { interval, day, history } = match;
      const month = history[0].date.slice(0, 7);
      const next = due(shiftMonth(month, interval), day);
      const missed = (periods: number) =>
        observedThrough >
        Date.parse(due(shiftMonth(month, interval * periods), day)) +
          3 * 86400000;
      if (missed(3)) continue;
      const stopped = missed(2);
      const kind = transfer
        ? "固定轉帳"
        : (match.variable && t.classification?.categoryId !== "software") ||
            ["utilities", "insurance", "housing"].includes(
              t.classification?.categoryId ?? "",
            )
          ? "生活帳單"
          : "訂閱服務";
      const amountKey = key + ":" + match.amount;
      result.push({
        ...match,
        accountId: t.accountId,
        // 其他方案消失後，剩下的方案也要保留已使用的金額鍵。
        key:
          match === basePlan && !previousByKey.has(amountKey) ? key : amountKey,
        name,
        currency: t.currency,
        next,
        kind,
        stopped,
      });
    }
  }
  return result.sort((a, b) => a.next.localeCompare(b.next));
}

// 永遠從原始基準日推算，月底及閏日遇到短月時不永久改變扣款日。
function similar(
  manual: RecurringExpense,
  auto: RecurringExpense,
  pref: RecurringPreference | undefined,
) {
  if (
    manual.currency !== auto.currency ||
    (manual.accountId && manual.accountId !== auto.accountId) ||
    pref?.distinctId === manual.key
  )
    return false;
  const normalize = (name: string) =>
    name.normalize("NFKC").toUpperCase().replace(/\s+/g, "");
  return (
    [auto.name, pref?.name].some(
      (name) => name && normalize(name) === normalize(manual.name),
    ) ||
    (manual.amount === auto.amount &&
      manual.interval === auto.interval &&
      Math.abs(dayOf(manual.next) - dayOf(auto.next)) <= 3)
  );
}

export function recurringSummary(
  items: RecurringExpense[],
  prefs: RecurringPreferences,
  rates: Record<string, number>,
  today: string,
  manual: (Omit<ManualRecurringInput, "transactionId"> & {
    id: string;
    currency?: string;
    source?: Charge;
  })[] = [],
) {
  const totals = { 固定轉帳: 0, 生活帳單: 0, 訂閱服務: 0 };
  const active: RecurringExpense[] = [],
    paused: RecurringExpense[] = [],
    excluded: RecurringExpense[] = [];
  const missing = new Set<string>();
  let remaining = 0,
    count = 0;
  // 合併只改變顯示名稱與類型，金額、日期及追蹤狀態都跟隨自動項目。
  const byId = new Map(manual.map((plan) => [plan.id, plan]));
  // 即使本次快照不再包含自動項目，也不把合併的手動設定當成獨立支出。
  const linked = new Set(Object.values(prefs).map((pref) => pref.manualId));
  const detected = items.map((item) => {
    const pref = prefs[item.key];
    // GET 補建快照只在本次回應合併，不提交追蹤設定。
    const plan = pref?.manualId
      ? byId.get(pref.manualId)
      : manual.find(
          (p) =>
            p.source?.transactionId &&
            p.accountId === item.accountId &&
            !linked.has(p.id) &&
            pref?.distinctId !== p.id &&
            includesRecurringTransaction(item, p.source.transactionId),
        );
    if (plan) linked.add(plan.id);
    return {
      ...item,
      ...(plan && {
        mergedKey: plan.id,
        sourceTransactionId: plan.source?.transactionId,
        originalName: item.name,
        name: plan.name,
      }),
      kind: pref?.kind ?? plan?.kind ?? item.kind,
    };
  });
  // 銀行去重後保留所有設定，已合併者優先，否則先建立的設定繼續計入。
  const claimed = new Set(
    manual.filter((p) => linked.has(p.id)).map((p) => p.source?.transactionId),
  );
  const plans: RecurringExpense[] = manual
    .filter((plan) => !linked.has(plan.id))
    .map(({ id, source, ...plan }) => ({
      ...plan,
      currency: plan.currency ?? "TWD",
      key: id,
      anchor: plan.next,
      manual: true,
      sourceTransactionId: source?.transactionId,
      history: source ? [source] : [],
      next: nextDue(
        plan.next,
        plan.interval,
        today,
        source?.date === plan.next,
      ),
      variable: false,
      priceChanged: false,
      duplicate: false,
      stopped: false,
    }));
  for (const plan of plans) {
    if (!plan.sourceTransactionId) continue;
    if (claimed.has(plan.sourceTransactionId)) plan.sourceConflict = true;
    claimed.add(plan.sourceTransactionId);
  }
  const suggestions: { manualKey: string; autoKey: string }[] = [];
  for (const item of [...detected, ...plans].sort((a, b) =>
    a.next.localeCompare(b.next),
  )) {
    const pref = prefs[item.key];
    if (
      pref?.excluded ||
      (pref?.cancelledAt && pref.cancelledAt === item.history[0]?.date)
    ) {
      excluded.push(item);
      continue;
    }
    if (item.stopped || item.sourceConflict) {
      paused.push(item);
      continue;
    }
    if (!item.manual && !item.mergedKey) {
      for (const plan of plans)
        if (!plan.sourceConflict && similar(plan, item, pref))
          suggestions.push({ manualKey: plan.key, autoKey: item.key });
    }
    active.push(item);
    const rate = item.currency === "TWD" ? 1 : rates[item.currency];
    if (!(rate > 0)) {
      missing.add(item.currency);
      continue;
    }
    totals[item.kind] += (item.amount * rate) / item.interval;
    if (item.next >= today && item.next.slice(0, 7) === today.slice(0, 7)) {
      remaining += item.amount * rate;
      count++;
    }
  }
  const monthly = Object.values(totals).reduce((a, b) => a + b, 0);
  return {
    suggestions,
    active,
    paused,
    excluded,
    monthly,
    totals,
    remaining,
    count,
    missing: [...missing],
  };
}
