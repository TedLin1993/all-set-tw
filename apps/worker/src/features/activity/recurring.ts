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

/** AI 對單一商家的判斷，以 identity() 的 merchant 為鍵。 */
export type RecurringMerchantJudgment = {
  recurring: boolean;
  /** 顯示名稱，null 表示沿用原始摘要。 */
  name: string | null;
};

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

type RecordedCharge = Charge & { accountId: string };

const daysApart = (a: string, b: string) =>
  Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
/** 外幣訂閱入帳的台幣金額會隨匯率浮動，一成內視為同一個價格。 */
const similarAmount = (a: number, b: number) =>
  Math.abs(a - b) <= Math.max(a, b) * 0.1;

/** 兩段扣款並行至少兩期才是不同方案，只重疊一次視為調整方案或換扣款日。 */
function concurrent(newer: Charge[], older: Charge[]) {
  const months = new Set(newer.map((r) => r.date.slice(0, 7)));
  const shared = new Set(
    older.map((r) => r.date.slice(0, 7)).filter((month) => months.has(month)),
  );
  const start = newer.at(-1)!.date;
  return shared.size > 1 || older.filter((r) => r.date > start).length > 1;
}

// 兩次規律扣款就成立，不要求金額相近，是否列入由呼叫端決定。
// 金額與扣款日都跟隨最近一期。
function schedules(rows: RecordedCharge[]) {
  const monthCount = new Set(rows.map((r) => r.date.slice(0, 7))).size;
  // 扣款過於密集時是一般消費，日期容易碰巧相符。
  if (rows.length > monthCount * 3) return [];
  const strict = rows.length > monthCount * 1.5;
  const free = new Set(
    [...rows].sort(
      (a, b) =>
        b.date.localeCompare(a.date) || Number(a.pending) - Number(b.pending),
    ),
  );
  // 同一期有多筆時依序比較金額、帳戶與入帳狀態，數字越小越可能屬於同一方案。
  const mismatch = (row: RecordedCharge, other: RecordedCharge) =>
    Number(!similarAmount(row.amount, other.amount)) * 4 +
    Number(row.accountId !== other.accountId) * 2 +
    Number(row.pending);
  const distance = (from: RecordedCharge, to: RecordedCharge, months: number) =>
    daysApart(
      to.date,
      due(shiftMonth(from.date.slice(0, 7), -months), dayOf(from.date)),
    );
  const previousCharge = (from: RecordedCharge, months: number) =>
    [...free]
      .filter(
        (r) =>
          r.date < from.date &&
          distance(from, r, months) <= 3 &&
          (!strict || similarAmount(r.amount, from.amount)),
      )
      .sort(
        (a, b) =>
          mismatch(a, from) - mismatch(b, from) ||
          distance(from, a, months) - distance(from, b, months),
      )[0];
  const trace = (from: RecordedCharge, interval: number) => {
    const history = [from];
    let misses = 0;
    let gap = interval;
    for (;;) {
      const last = history.at(-1)!;
      let found = previousCharge(last, interval);
      if (!found) {
        found = previousCharge(last, interval * 2);
        if (!found) break;
        misses++;
        if (history.length === 1) gap = interval * 2;
      }
      history.push(found);
    }
    return { interval, gap, history, score: history.length - misses };
  };

  const plans: { interval: number; history: RecordedCharge[] }[] = [];
  // 已歸入方案的扣款會從 free 移除，不會再成為起點。
  for (const head of free) {
    const { interval, gap, history, score } = [1, 2, 3]
      .map((months) => trace(head, months))
      .reduce((best, track) => (track.score > best.score ? track : best));
    if (score < 2 || history.filter((r) => !r.pending).length < 2) continue;
    // 單次購買碰巧落在同一期時，把前一期留給更相符的那筆扣款。
    const prior = history[1];
    if (
      [...free].some(
        (r) =>
          r !== head &&
          daysApart(r.date, head.date) <= 3 &&
          distance(r, prior, gap) <= 3 &&
          mismatch(r, prior) < mismatch(head, prior),
      )
    )
      continue;
    for (const row of history) free.delete(row);
    const plan = plans.find((p) => !concurrent(p.history, history));
    if (plan)
      plan.history = [...plan.history, ...history].sort((a, b) =>
        b.date.localeCompare(a.date),
      );
    else plans.push({ interval, history });
  }

  return plans.map(({ interval, history }) => {
    const [latest, before] = history;
    const additionalCharges = [...free].filter((r) =>
      history.some((charge) => daysApart(charge.date, r.date) <= 3),
    );
    for (const row of additionalCharges) free.delete(row);
    // 短月以月底扣款時保留原本的日期，下一期才會回到 31 日。
    const priorDay = dayOf(before.date);
    const day =
      due(latest.date.slice(0, 7), priorDay) === latest.date
        ? priorDay
        : dayOf(latest.date);
    const older = history.slice(1, 4);
    const priceChanged =
      !latest.pending &&
      (!similarAmount(latest.amount, before.amount) ||
        (latest.amount !== before.amount &&
          older.length > 1 &&
          older.every((r) => r.amount === before.amount)));
    return {
      interval,
      day,
      history,
      // 待入帳金額可能只是預先授權，以最近一筆已入帳金額預估。
      amount: history.find((r) => !r.pending)!.amount,
      priceChanged,
      duplicate: additionalCharges.length > 0,
      additionalCharges,
    };
  });
}

/**
 * 生活帳單每期金額不同時取最近最多四期平均，避免以單一季節推算全年。
 * 原本固定的金額變動時視為調整費率，採用新金額。
 */
function averageBill(history: Charge[]) {
  const amounts = history.filter((r) => !r.pending).map((r) => r.amount);
  const same = (values: number[]) => values.every((n) => n === values[0]);
  if (
    same(amounts.slice(0, 3)) ||
    (amounts.length > 2 && same(amounts.slice(1, 4)))
  )
    return;
  const sample = amounts.slice(0, 4);
  return sample.reduce((a, b) => a + b, 0) / sample.length;
}

/** 存款帳戶的摘要可能只有遮罩姓名或帳號，沒有轉帳字樣，仍視為轉帳對象。 */
function isPayeeOnly(t: BankTransactionRow, name: string) {
  return (
    t.accountType !== "credit" &&
    (/^[\d\s*-]+$/.test(name) ||
      /(?<!\p{Script=Han})(?:\p{Script=Han}{1,2}\s?[*○〇◯]+\s?\p{Script=Han}{0,2}|[*○〇◯]+\s?\p{Script=Han}{1,2})(?!\p{Script=Han})/u.test(
        name,
      ))
  );
}

/** 依幣別與商家分組可能屬於定期支出的扣款，由新到舊排列。 */
function collectCharges(data: BankData, today: string) {
  const groups = new Map<
    string,
    {
      merchant: string;
      transfer: boolean;
      rows: RecordedCharge[];
    }
  >();
  const details = new Map<
    Charge,
    {
      transaction: BankTransactionRow;
      merchant: string;
      name: string;
      transfer: boolean;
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
  const transactions = deduplicateBankTransactions(data.transactions);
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
    const id = identity(t);
    if (!id) continue;
    const transfer = id.transfer || isPayeeOnly(t, id.name);
    const group = groups.get(id.group) ?? {
      merchant: id.merchant,
      transfer: false,
      rows: [] as RecordedCharge[],
    };
    const row = {
      accountId: t.accountId,
      transactionId: t.id,
      date,
      amount: -t.amount,
      pending: t.status === "pending",
    };
    details.set(row, {
      transaction: t,
      merchant: id.merchant,
      name: id.name,
      transfer,
    });
    group.rows.push(row);
    group.transfer ||= transfer;
    groups.set(id.group, group);
  }
  for (const { rows } of groups.values())
    rows.sort(
      (a, b) =>
        b.date.localeCompare(a.date) || a.accountId.localeCompare(b.accountId),
    );
  return { groups, details, observed };
}

/** 已有規律扣款、需要由 AI 判斷是否為定期支出的商家。轉帳對象不送出。 */
export function findRecurringMerchants(data: BankData, today: string) {
  const merchants = new Set<string>();
  for (const { merchant, transfer, rows } of collectCharges(
    data,
    today,
  ).groups.values())
    if (!transfer && schedules(rows).length) merchants.add(merchant);
  return [...merchants];
}

/** 轉帳對象只有姓名或帳號，AI 無從判斷用途，改以連續三期金額相近認定。 */
function isFixedTransfer(history: Charge[]) {
  return (
    history.length >= 3 &&
    history.slice(1, 3).every((r) => similarAmount(r.amount, history[0].amount))
  );
}

export function detectRecurring(
  data: BankData,
  today: string,
  judgments: ReadonlyMap<string, RecurringMerchantJudgment>,
  previous: RecurringExpense[] = [],
  preferences: RecurringPreferences = {},
) {
  // 金額、帳戶與日期都可能改變，依交易識別碼沿用上次的追蹤鍵，保留使用者設定。
  const trackedKeys = new Map<string, { key: string; priority: number }>();
  for (const { key, history } of previous) {
    // 多個舊項目合成一筆時，先保留手動關聯，再保留有設定的項目。
    const pref = preferences[key];
    const priority = pref?.manualId ? 2 : pref ? 1 : 0;
    for (const { transactionId } of history)
      if (transactionId) trackedKeys.set(transactionId, { key, priority });
  }
  const { groups, details, observed } = collectCharges(data, today);
  const result: RecurringExpense[] = [];
  const usedKeys = new Set<string>();
  for (const { rows, merchant, transfer } of groups.values()) {
    const judgment = transfer ? undefined : judgments.get(merchant);
    if (
      !transfer &&
      !judgment?.recurring &&
      !rows.some((row) => trackedKeys.has(row.transactionId!))
    )
      continue;
    // 尚未判斷的商家只保留已在追蹤的方案，不新增。使用者合併過手動項目
    // 即已確認是定期支出，AI 判斷為否時仍保留。
    const included = (history: Charge[], tracked: { priority: number }[]) => {
      if (transfer) return tracked.length > 0 || isFixedTransfer(history);
      if (judgment?.recurring) return true;
      return judgment
        ? tracked.some((entry) => entry.priority === 2)
        : tracked.length > 0;
    };
    // 同一項拆成多個方案時，與上次重疊最多的方案先取回原本的鍵。
    const plans = schedules(rows)
      .map((plan) => ({
        plan,
        tracked: plan.history
          .map((row) => trackedKeys.get(row.transactionId!))
          .filter((entry) => entry != null)
          .sort((a, b) => b.priority - a.priority),
      }))
      .filter(({ plan, tracked }) => included(plan.history, tracked))
      .sort((a, b) => b.tracked.length - a.tracked.length);
    for (const { plan, tracked } of plans) {
      const { interval, day, history } = plan;
      const { transaction: t, name } = details.get(history[0])!;
      const base = JSON.stringify([
        details.get(history.at(-1)!)!.transaction.accountId,
        t.currency,
        merchant,
      ]);
      const amountKey = base + ":" + plan.amount;
      let key = [...tracked.map((entry) => entry.key), base, amountKey].find(
        (candidate) => !usedKeys.has(candidate),
      );
      for (let n = 2; !key; n++)
        if (!usedKeys.has(amountKey + ":" + n)) key = amountKey + ":" + n;
      usedKeys.add(key);
      const displayName = judgment?.name;
      const observedThrough = Math.min(
        Date.parse(today),
        Date.parse(observed.get(t.accountId) ?? ""),
      );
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
        : ["utilities", "insurance", "housing"].includes(
              t.classification?.categoryId ?? "",
            )
          ? "生活帳單"
          : "訂閱服務";
      const average = kind === "生活帳單" ? averageBill(history) : undefined;
      result.push({
        ...plan,
        ...(average != null && { amount: average, priceChanged: false }),
        variable: average != null,
        accountId: t.accountId,
        key,
        name: displayName ?? name,
        ...(displayName && { originalName: name }),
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
  if (manual.currency !== auto.currency || pref?.distinctId === manual.key)
    return false;
  const normalize = (name: string) =>
    name.normalize("NFKC").toUpperCase().replace(/\s+/g, "");
  return (
    [auto.name, auto.originalName, pref?.name].some(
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
        originalName: item.originalName ?? item.name,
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
