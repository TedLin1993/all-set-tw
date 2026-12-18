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
  type RecurringPeriodInput,
  activityDateKey,
  deduplicateBankTransactions,
  MANUAL_CONNECTOR_ID,
} from "@taiwan-fin-hub/shared";

type Charge = RecurringExpense["history"][number];

type Period = RecurringPeriodInput & { charge: Charge; decisionId: number };

function applyPeriods(item: RecurringExpense, periods: Period[]) {
  const decisions = periods.filter(
    (p) => p.key === item.key || p.key === item.mergedKey,
  );
  if (!decisions.length) return item;
  const history = [...item.history];
  let next = item.next;
  for (const { due: date, charge, transactionId } of decisions) {
    if (!includesRecurringTransaction(item, transactionId))
      history.push(charge);
    if (date !== next) continue;
    next = due(
      shiftMonth(date.slice(0, 7), item.interval),
      item.day ?? dayOf(item.anchor ?? date),
    );
  }
  history.sort((a, b) => b.date.localeCompare(a.date));
  const {
    key,
    due: date,
    transactionId,
    decisionId,
  } = decisions.reduce((latest, entry) =>
    entry.decisionId > latest.decisionId ? entry : latest,
  );
  return {
    ...item,
    history,
    next,
    accountId: item.manual
      ? item.accountId
      : (history[0]?.accountId ?? item.accountId),
    lastDecision: { key, due: date, transactionId, decisionId },
    stopped: item.stopped && (item.matchOnly || next === item.next),
  };
}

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
    merchant,
    group: JSON.stringify([
      t.currency,
      merchant,
      transfer && !recipient ? t.accountId : null,
    ]),
  };
}

function median(values: number[]) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

// 每期只採一筆。允許一次缺月，但不讓密集消費中碰巧同日的三筆成為訂閱。
function schedule(rows: Charge[], matched: ReadonlyMap<string, Period>) {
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
          Number(matched.has(b.transactionId!)) -
            Number(matched.has(a.transactionId!)) ||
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
    // 已確認的扣款仍參與預估，但不以其金額否決其他期的規律性。
    const inferred = history
      .filter((row) => !matched.has(row.transactionId!))
      .map((row) => row.amount);
    const typical = median(inferred.length ? inferred : amounts);
    const fixed = amounts.every((n) => n === typical);
    const priceChanged =
      !fixed &&
      !history[0].pending &&
      amounts.slice(1, 4).every((n) => n === amounts[1]) &&
      amounts[0] !== amounts[1];
    // 兩段固定價格先後出現，且沒有同月並存的方案時，沿用新價格。
    const split = amounts.findIndex((n) => n !== amounts[0]);
    const repriced =
      split >= 2 &&
      amounts.length - split >= 2 &&
      amounts.slice(split).every((n) => n === amounts[split]) &&
      history.length === days.length &&
      history[1].date.slice(0, 7) ===
        shiftMonth(history[0].date.slice(0, 7), -interval);
    if (
      !fixed &&
      !priceChanged &&
      !repriced &&
      inferred.some((n) => Math.abs(n - typical) > typical * 0.4)
    )
      continue;
    // 最近已連續三期維持新價格時，以新價推算，不混入舊方案。
    const variable =
      !priceChanged &&
      !repriced &&
      !amounts.slice(0, 3).every((n) => n === amounts[0]);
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
function schedules(rows: Charge[], matched: ReadonlyMap<string, Period>) {
  const months = new Set(rows.map((r) => r.date.slice(0, 7)));
  if (months.size < 3 || rows.length > months.size * 3) return [];
  const byAmount = new Map<number, Charge[]>();
  for (const row of rows) {
    const bucket = byAmount.get(row.amount) ?? [];
    bucket.push(row);
    byAmount.set(row.amount, bucket);
  }
  const full = schedule(rows, matched);
  if (byAmount.size === 1 || rows.length === months.size)
    return full ? [full] : [];
  const plans = Array.from(byAmount.values())
    .map((bucket) => schedule(bucket, matched))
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

type RecordedCharge = Charge & { accountId: string };

// 同月反覆從不同帳戶扣款時，優先辨認並存的不同金額方案。
// 若無法用金額區分，就分帳戶偵測，避免把第二份訂閱當成重複扣款。
function accountSchedules(
  rows: RecordedCharge[],
  matched: ReadonlyMap<string, Period>,
) {
  const accounts = new Map<string, RecordedCharge[]>();
  const months = new Map<string, Set<string>>();
  for (const row of rows) {
    const list = accounts.get(row.accountId) ?? [];
    list.push(row);
    accounts.set(row.accountId, list);
    const month = row.date.slice(0, 7);
    const ids = months.get(month) ?? new Set<string>();
    ids.add(row.accountId);
    months.set(month, ids);
  }
  const combined = schedules(rows, matched);
  if (
    accounts.size === 1 ||
    combined.length > 1 ||
    (combined.length &&
      [...months.values()].filter((ids) => ids.size > 1).length < 2)
  )
    return combined;
  return [...accounts.values()].flatMap((bucket) => schedules(bucket, matched));
}

export function detectRecurring(
  data: BankData,
  today: string,
  previous: RecurringExpense[] = [],
  preferences: RecurringPreferences = {},
  periods: Period[] = [],
) {
  const previousByKey = new Map(previous.map((item) => [item.key, item]));
  const accountIds = new Set(data.accounts.map((account) => account.id));
  const previousKeys = new Map<string, { base: string; priority: number }>();
  for (const item of previous) {
    const base = item.key.slice(0, item.key.lastIndexOf("]") + 1);
    if (!base) continue;
    const [accountId] = JSON.parse(base);
    if (
      accountIds.size &&
      !accountIds.has(accountId) &&
      !periods.some((p) => p.key === item.key)
    )
      continue;
    // 舊版分帳戶追蹤的項目合成一筆時，先保留手動關聯，再保留有設定的項目。
    const pref = preferences[item.key];
    const priority = pref?.manualId ? 2 : pref ? 1 : 0;
    for (const charge of item.history) {
      if (charge.transactionId)
        previousKeys.set(charge.transactionId, { base, priority });
    }
  }
  const groups = new Map<
    string,
    { merchant: string; rows: RecordedCharge[] }
  >();
  const details = new Map<
    Charge,
    { transaction: BankTransactionRow; name: string; transfer: boolean }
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
  const transactions = deduplicateBankTransactions(data.transactions);
  const matched = new Map(periods.map((p) => [p.transactionId, p]));
  // 已配對摘要只延伸至同幣別、相近日期及同額的後續扣款。
  const aliases = new Map<string, Period[]>();
  for (const t of transactions) {
    const period = matched.get(t.id);
    if (!period?.key.startsWith("[")) continue;
    const id = identity(t);
    if (!id || id.transfer) continue;
    const list = aliases.get(id.group) ?? [];
    list.push(period);
    aliases.set(id.group, list);
  }
  for (const t of transactions) {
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
    const period = matched.get(t.id);
    if (period && !period.key.startsWith("[")) continue;
    let id = identity(t);
    const candidates =
      id &&
      aliases
        .get(id.group)
        ?.filter(
          (p) =>
            date > p.due &&
            p.charge.amount === -t.amount &&
            Math.abs(dayOf(date) - dayOf(p.due)) <= 3,
        );
    const target =
      period ??
      (candidates?.length &&
      candidates.every((p) => p.key === candidates[0].key)
        ? candidates[0]
        : undefined);
    if (target) {
      const [, currency, merchant] = JSON.parse(
        target.key.slice(0, target.key.lastIndexOf("]") + 1),
      );
      if (currency !== t.currency) continue;
      id = {
        merchant,
        group: JSON.stringify([currency, merchant, null]),
        name: previousByKey.get(target.key)?.name ?? merchant,
        transfer: merchant.startsWith("轉帳 · "),
      };
      previousKeys.set(t.id, {
        base: target.key.slice(0, target.key.lastIndexOf("]") + 1),
        priority: 3,
      });
    }
    if (!id) continue;
    const group = groups.get(id.group) ?? {
      merchant: id.merchant,
      rows: [] as RecordedCharge[],
    };
    const row = {
      accountId: t.accountId,
      transactionId: t.id,
      date: period?.due ?? date,
      amount: -t.amount,
      pending: t.status === "pending",
    };
    details.set(row, { transaction: t, name: id.name, transfer: id.transfer });
    group.rows.push(row);
    groups.set(id.group, group);
  }
  const result: RecurringExpense[] = [];
  const plansByKey = new Map<string, ReturnType<typeof schedules>>();
  for (const { rows, merchant } of groups.values()) {
    rows.sort(
      (a, b) =>
        b.date.localeCompare(a.date) || a.accountId.localeCompare(b.accountId),
    );
    const matches = accountSchedules(rows, matched);
    const candidates = matches.map((plan) => {
      const { transaction: t } = details.get(plan.history.at(-1)!)!;
      const fallback = JSON.stringify([t.accountId, t.currency, merchant]);
      const prior = plan.history
        .map((row) => previousKeys.get(row.transactionId!))
        .filter((entry) => entry != null)
        .sort((a, b) => b.priority - a.priority)[0];
      return { plan, fallback, prior: prior?.base };
    });
    for (const candidate of candidates) {
      const { fallback, prior } = candidate;
      let { plan } = candidate;
      let key = prior ?? fallback;
      // 同額並存時，舊帳戶與換卡後的紀錄可能分成兩組。只有兩組都能
      // 追溯到同一舊鍵且期別不重疊時，才接回同一個方案。
      const peers = candidates.filter(
        (other) =>
          other.plan.amount === plan.amount &&
          (other.prior ?? other.fallback) === key,
      );
      if (peers.length > 1) {
        const history = peers
          .flatMap((p) => p.plan.history)
          .sort((a, b) => b.date.localeCompare(a.date));
        const combined =
          peers.every((p) => p.prior === key) && schedule(history, matched);
        if (combined && combined.history.length === history.length) {
          if (candidate !== peers[0]) continue;
          plan = {
            ...combined,
            additionalCharges: peers.flatMap((p) => p.plan.additionalCharges),
            duplicate: peers.some((p) => p.plan.duplicate),
          };
        } else key = fallback;
      }
      const plans = plansByKey.get(key) ?? [];
      plans.push(plan);
      plansByKey.set(key, plans);
    }
  }
  for (const [key, plans] of plansByKey) {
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
    for (const match of plans) {
      const { interval, day, history } = match;
      const { transaction: t, transfer, name } = details.get(history[0])!;
      const observedThrough = Math.min(
        Date.parse(today),
        Date.parse(observed.get(t.accountId) ?? ""),
      );
      const month = history[0].date.slice(0, 7);
      const next = due(shiftMonth(month, interval), day);
      const amountKey = key + ":" + match.amount;
      const seriesKey =
        match === basePlan && !previousByKey.has(amountKey) ? key : amountKey;
      let effective = next;
      for (const period of periods) {
        if (period.key === seriesKey && period.due === effective)
          effective = due(shiftMonth(effective.slice(0, 7), interval), day);
      }
      const missed = (periods: number) =>
        observedThrough >
        Date.parse(
          due(shiftMonth(effective.slice(0, 7), interval * (periods - 1)), day),
        ) +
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
      for (const row of [...history, ...match.additionalCharges]) {
        const actual = matched.get(row.transactionId!)?.charge;
        if (actual) Object.assign(row, actual);
      }
      result.push({
        ...match,
        accountId: t.accountId,
        // 其他方案消失後，剩下的方案也要保留已使用的金額鍵。
        key: seriesKey,
        name,
        currency: t.currency,
        next: effective,
        kind,
        stopped,
      });
    }
  }
  // 缺少足夠樣本時仍保留已配對的項目，讓使用者能查閱與解除，不計入預估。
  for (const original of previous) {
    if (result.some((item) => item.key === original.key)) continue;
    const confirmed = periods
      .filter((period) => period.key === original.key)
      .map((period) => period.charge)
      .sort((a, b) => b.date.localeCompare(a.date));
    if (!confirmed.length) continue;
    result.push({
      ...original,
      history: confirmed,
      accountId: confirmed[0].accountId ?? original.accountId,
      additionalCharges: [],
      duplicate: false,
      priceChanged: false,
      stopped: true,
      matchOnly: true,
    });
  }
  return result.sort((a, b) => a.next.localeCompare(b.next));
}

// 永遠從原始基準日推算，月底及閏日遇到短月時不永久改變扣款日。
function similar(
  manual: RecurringExpense,
  auto: RecurringExpense,
  pref: RecurringPreference | undefined,
) {
  if (manual.currency !== auto.currency || pref?.distinctId === manual.key)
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
  periods: Period[] = [],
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
  const paired = new Map(periods.map((p) => [p.transactionId, p.key]));
  const detected = items.map((item) => {
    const pref = prefs[item.key];
    // GET 補建快照只在本次回應合併，不提交追蹤設定。
    const plan = pref?.manualId
      ? byId.get(pref.manualId)
      : manual.find(
          (p) =>
            p.source?.transactionId &&
            !paired.has(p.source.transactionId) &&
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
  for (const plan of [...detected, ...plans]) {
    if (!plan.sourceTransactionId) continue;
    const owner = paired.get(plan.sourceTransactionId);
    if (
      (!plan.mergedKey && claimed.has(plan.sourceTransactionId)) ||
      (owner && owner !== plan.key && owner !== plan.mergedKey)
    )
      plan.sourceConflict = true;
    claimed.add(plan.sourceTransactionId);
  }
  const suggestions: { manualKey: string; autoKey: string }[] = [];
  for (const item of [...detected, ...plans]
    .map((i) => applyPeriods(i, periods))
    .sort((a, b) => a.next.localeCompare(b.next))) {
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
