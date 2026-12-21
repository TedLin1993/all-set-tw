import { normalizeFinancialDate } from "./activity/items";
import type {
  BankAccountResponse as BankAccountRow,
  CreditCardBillResponse as CreditCardBillRow,
} from "./api/bank";

/** 從今天起算，幾天內到期的應繳款會列入提醒（含今天）。 */
export const PAYMENT_REMINDER_DAYS = 3;
/** 明確待繳但已過期限時，最多再提醒幾天，避免停用來源的舊帳單一直留著。 */
const OVERDUE_REMINDER_DAYS = 7;
/** 帳戶快照超過此時間未更新時，不直接判定為待繳，改提示請確認。 */
const STALE_SNAPSHOT_MS = 48 * 60 * 60 * 1000;
/**
 * 外幣款項由台幣帳戶扣繳時，銀行以賣出匯率換匯，通常高於匯率表的參考匯率；
 * 換算時加上此緩衝，避免低估應扣金額而誤判夠扣。
 */
const FX_DEBIT_BUFFER = 1.02;

/**
 * - `due`：來源明確標示待繳，期限內。
 * - `confirm`：繳款狀態未知或資料過舊，只提示請確認。
 * - `overdue`：來源明確標示待繳，但已過期限（同步可能尚未反映當日繳款）。
 * - `collection_failed`：貸款來源明確標示扣款未完成。
 * - `insufficient_funds`：扣款帳戶目前可用餘額不足以支付期限內所有要扣的款項。
 */
export type PaymentReminderState =
  "due" | "confirm" | "overdue" | "collection_failed" | "insufficient_funds";

/**
 * 扣款帳戶餘額比對結果，與 `state` 分開：資料是否新鮮和款項是否緊急可以同時成立。
 * - `covered`：可用餘額足以支付同一扣款帳戶期限內所有要扣的款項。
 * - `insufficient`：可用餘額不足。
 * - `stale`：扣款帳戶資料過舊，餘額可能不準確，未比對。
 * - `unknown`：款項金額、匯率或扣款帳戶餘額不明，未比對。
 * - `not_set`：未設定扣款帳戶。
 */
export type PaymentBalanceCheck =
  "covered" | "insufficient" | "stale" | "unknown" | "not_set";

export interface PaymentReminder {
  accountId: string;
  connectorId: string;
  kind: "card" | "loan";
  name: string;
  /** 剩餘應繳金額；來源未提供時為 undefined。 */
  amount?: number;
  statementAmount?: number;
  paidAmount?: number;
  currency: string;
  dueDate?: string;
  /** 0 為今天到期，負數為已過期限。 */
  daysUntilDue?: number;
  state: PaymentReminderState;
  asOfAt?: string;
  /** 款項帳戶本身的資料過舊（超過 48 小時未更新）。 */
  stale: boolean;
  balanceCheck: PaymentBalanceCheck;
  /** 扣款帳戶；有設定且帳戶存在時填入，不論餘額是否比對。 */
  paymentAccount?: {
    id: string;
    connectorId: string;
    /** 機構與帳號末碼，供畫面顯示。 */
    name: string;
    /** 只有機構名稱，供推播使用，避免鎖定畫面出現帳號末碼。 */
    institution: string;
    /** 扣款帳戶幣別，即差額的幣別；外幣款項可由台幣帳戶扣繳。 */
    currency: string;
    asOfAt?: string;
  };
  /** 扣款帳戶可用餘額與期限內應扣總額的差額（扣款帳戶幣別）；只有餘額不足時填入。 */
  shortfall?: number;
  /** 同帳戶有已繳金額未知的帳單，按全額估算。 */
  estimatedBalance?: boolean;
}

/** 可能有欠款，但帳戶與近期帳單都沒有繳款期限的信用卡，通常是帳單資料缺漏。 */
export interface MissingDueDateCard {
  accountId: string;
  connectorId: string;
  name: string;
  currency: string;
  asOfAt?: string;
  stale: boolean;
}

type UpcomingDebit = {
  accountId: string | null;
  amount: number;
  currency: string;
};

export interface PaymentReminderSummary {
  /** 總覽期間內含定期支出的存款帳戶預估差額，以扣款帳戶幣別表示。 */
  recurringShortfalls?: Map<string, number>;
  /** 需要顯示的提醒，依緊急程度排序。 */
  reminders: PaymentReminder[];
  /** 扣款帳戶可用餘額足夠而隱藏的提醒。 */
  covered: PaymentReminder[];
  /**
   * 無法判斷繳款期限的信用卡。不屬於提醒，網頁與推播不顯示，
   * 只讓 AI 助理避免把沒有提醒解讀成沒有款項。
   */
  missingDueDate: MissingDueDateCard[];
}

export function taipeiDateKey(now: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function dateKey(value?: string | null) {
  const normalized = normalizeFinancialDate(value ?? undefined).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : undefined;
}

function daysBetween(from: string, to: string) {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round(
    (Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / 86_400_000,
  );
}

export function isSnapshotStale(asOfAt: string | null | undefined, now: Date) {
  if (!asOfAt) return true;
  const time = new Date(asOfAt).getTime();
  return !Number.isFinite(time) || now.getTime() - time > STALE_SNAPSHOT_MS;
}

function loanLabel(account: BankAccountRow) {
  if (account.loanCategory === "housing") return "房貸";
  if (account.loanCategory === "personal") return "信貸";
  return "貸款";
}

/** 欠款不是 0 或未知，卻找不到繳款期限時回傳 `missing_due_date`。 */
function cardReminder(
  account: BankAccountRow,
  bills: CreditCardBillRow[],
  today: string,
  now: Date,
  days: number,
): PaymentReminder | "missing_due_date" | null {
  // 正餘額是溢繳、0 是沒有欠款；兩者都無需繳款。
  if (account.balance != null && account.balance >= 0) return null;
  const accountBills = bills
    .filter((bill) => bill.accountId === account.id)
    .sort((a, b) => b.billingPeriod.localeCompare(a.billingPeriod));
  const dueDate =
    dateKey(account.paymentDueDate) ?? dateKey(accountBills[0]?.paymentDueDate);
  if (!dueDate) return "missing_due_date";
  // 只採用同一個繳款期限的帳單狀態，避免拿上一期「已繳」蓋掉本期。
  const bill = accountBills.find(
    (item) => dateKey(item.paymentDueDate) === dueDate,
  );
  if (bill?.isPaid === 1) return null;
  if (bill?.statementAmount != null && bill.statementAmount <= 0) return null;

  const amount =
    bill?.statementAmount != null
      ? Math.max(bill.statementAmount - (bill.paidAmount ?? 0), 0)
      : undefined;
  if (amount === 0) return null;

  const daysUntilDue = daysBetween(today, dueDate);
  const explicitlyUnpaid = bill?.isPaid === 0;
  if (daysUntilDue > days) return null;
  if (daysUntilDue < 0 && !explicitlyUnpaid) return null;
  if (daysUntilDue < -OVERDUE_REMINDER_DAYS) return null;

  const stale = isSnapshotStale(account.asOfAt, now);
  return {
    accountId: account.id,
    connectorId: account.connectorId,
    kind: "card",
    name: `${account.institutionName ?? ""}信用卡`,
    amount,
    statementAmount: bill?.statementAmount ?? undefined,
    paidAmount: bill?.paidAmount ?? undefined,
    currency: bill?.currency ?? account.currency,
    dueDate,
    daysUntilDue,
    state:
      !explicitlyUnpaid || stale
        ? "confirm"
        : daysUntilDue < 0
          ? "overdue"
          : "due",
    asOfAt: account.asOfAt ?? undefined,
    stale,
    balanceCheck: "not_set",
  };
}

function loanReminder(
  account: BankAccountRow,
  today: string,
  now: Date,
  days: number,
): PaymentReminder | null {
  const dueDate = dateKey(account.paymentDueDate);
  const daysUntilDue = dueDate ? daysBetween(today, dueDate) : undefined;
  const base = {
    accountId: account.id,
    connectorId: account.connectorId,
    kind: "loan" as const,
    name: `${account.institutionName ?? ""}${loanLabel(account)}`,
    amount: account.loanPaymentAmount ?? undefined,
    currency: account.currency,
    dueDate,
    daysUntilDue,
    asOfAt: account.asOfAt ?? undefined,
    stale: isSnapshotStale(account.asOfAt, now),
    balanceCheck: "not_set" as const,
  };
  if (account.loanPaymentStatus === "collection_incomplete")
    return { ...base, state: "collection_failed" };
  // 貸款來源沒有已繳狀態，期限過後通常會換成下一期，只提醒即將扣款的期別。
  if (daysUntilDue === undefined) return null;
  if (daysUntilDue < 0 || daysUntilDue > days) return null;
  if (account.loanPaymentAmount != null && account.loanPaymentAmount <= 0)
    return null;
  return { ...base, state: "confirm" };
}

const STATE_PRIORITY: Record<PaymentReminderState, number> = {
  collection_failed: 0,
  insufficient_funds: 1,
  overdue: 2,
  due: 3,
  confirm: 4,
};

function roundCurrency(value: number) {
  return Math.round(value * 100) / 100;
}

function paymentAccountOf(account: BankAccountRow) {
  const institution = account.institutionName ?? "扣款帳戶";
  return {
    id: account.id,
    connectorId: account.connectorId,
    name: [institution, account.accountName].filter(Boolean).join(" "),
    institution,
    currency: account.currency,
    asOfAt: account.asOfAt ?? undefined,
  };
}

/**
 * 將款項換算成扣款帳戶幣別。只支援同幣別，或外幣款項由台幣帳戶扣繳
 * （以匯率表換算並加上換匯緩衝）；金額或匯率未知時回傳 undefined。
 */
function amountInPayerCurrency(
  reminder: Pick<
    PaymentReminder,
    "amount" | "estimatedBalance" | "statementAmount" | "currency"
  >,
  payerCurrency: string,
  ratesToTwd: Readonly<Record<string, number>>,
) {
  const amount =
    reminder.amount ??
    (reminder.estimatedBalance ? reminder.statementAmount : undefined);
  if (amount === undefined) return undefined;
  if (reminder.currency === payerCurrency) return amount;
  const rate =
    payerCurrency === "TWD" ? ratesToTwd[reminder.currency] : undefined;
  return rate != null && Number.isFinite(rate) && rate > 0
    ? amount * rate * FX_DEBIT_BUFFER
    : undefined;
}

/**
 * 依扣款帳戶可用餘額調整提醒：同一扣款帳戶的期限內款項（含已過期限與扣款未完成）
 * 換算成扣款帳戶幣別加總後比較。夠扣時隱藏待繳與待確認的提醒；不夠時改為餘額不足。
 * 任一金額未知、無法換算、餘額未知或資料過舊時不判斷，維持原提醒，並以 `balanceCheck`
 * 標示未比對的原因。有設定扣款帳戶時一律記下，讓使用者分辨「未設定」與「未比對」。
 */
function applyPaymentAccounts(
  reminders: PaymentReminder[],
  accounts: BankAccountRow[],
  now: Date,
  ratesToTwd: Readonly<Record<string, number>>,
  upcomingDebits: UpcomingDebit[],
) {
  const byId = new Map(accounts.map((item) => [item.id, item]));
  const groups = new Map<string, PaymentReminder[]>();
  for (const reminder of reminders) {
    const payerId = byId.get(reminder.accountId)?.paymentAccountId;
    if (!payerId) continue;
    groups.set(payerId, [...(groups.get(payerId) ?? []), reminder]);
  }
  const debits = new Map<string, UpcomingDebit[]>();
  for (const debit of upcomingDebits) {
    const id = debit.accountId;
    if (
      !id ||
      !["deposit", "checking", "savings"].includes(
        byId.get(id)?.accountType ?? "",
      )
    )
      continue;
    if (!groups.has(id)) groups.set(id, []);
    const list = debits.get(id) ?? [];
    list.push(debit);
    debits.set(id, list);
  }
  const recurringShortfalls = new Map<string, number>();
  const covered = new Set<PaymentReminder>();
  for (const [payerId, group] of groups) {
    const payer = byId.get(payerId);
    const mark = (balanceCheck: PaymentBalanceCheck) => {
      for (const item of group) {
        item.balanceCheck = balanceCheck;
        if (payer) item.paymentAccount = paymentAccountOf(payer);
      }
    };
    // 扣款帳戶已不存在時視同未設定。
    if (!payer) continue;
    if (isSnapshotStale(payer.asOfAt, now)) {
      mark("stale");
      continue;
    }
    const available = payer.availableBalance ?? payer.balance;
    const estimated = group.some((item) => item.estimatedBalance);
    const amounts = [...group, ...(debits.get(payerId) ?? [])].map((item) =>
      amountInPayerCurrency(item, payer.currency, ratesToTwd),
    );
    if (available == null || amounts.some((amount) => amount === undefined)) {
      mark("unknown");
      continue;
    }
    if (estimated) {
      for (const item of group) item.estimatedBalance = true;
    }
    const required = amounts.reduce((sum, amount) => sum! + amount!, 0)!;
    const adjustable = group.filter(
      (item) => item.state === "due" || item.state === "confirm",
    );
    if (available >= required) {
      mark("covered");
      for (const item of adjustable) covered.add(item);
      continue;
    }
    mark("insufficient");
    const shortfall = roundCurrency(required - available);
    if (debits.has(payerId)) recurringShortfalls.set(payerId, shortfall);
    for (const item of adjustable) {
      item.state = "insufficient_funds";
      item.shortfall = shortfall;
    }
  }
  return {
    recurringShortfalls,
    reminders: reminders.filter((item) => !covered.has(item)),
    covered: reminders.filter((item) => covered.has(item)),
  };
}

/**
 * 依帳戶快照與帳單整理近期應繳款。缺少繳款狀態時不視為已繳，
 * 也不直接判定為待繳或逾期。設定扣款帳戶時再依可用餘額隱藏或升級提醒。
 * 指定 upcomingDays 時，只列今天至指定天數內的款項，未確認的卡費只提供帳單金額。
 * upcomingDebits 由總覽傳入已篩選至相同期間的定期支出。
 * 找不到繳款期限的信用卡另外列在 `missingDueDate`，不產生提醒。
 * `ratesToTwd` 為各幣別對台幣匯率，用於外幣款項由台幣帳戶扣繳時的換算。
 */
export function collectPaymentReminders(
  accounts: BankAccountRow[],
  bills: CreditCardBillRow[],
  now = new Date(),
  ratesToTwd: Readonly<Record<string, number>> = {},
  upcomingDays?: number,
  upcomingDebits: UpcomingDebit[] = [],
): PaymentReminderSummary {
  const days = upcomingDays ?? PAYMENT_REMINDER_DAYS;
  const today = taipeiDateKey(now);
  const reminders: PaymentReminder[] = [];
  const missingDueDate: MissingDueDateCard[] = [];
  for (const account of accounts) {
    const reminder =
      account.accountType === "credit"
        ? cardReminder(account, bills, today, now, days)
        : account.accountType === "loan"
          ? loanReminder(account, today, now, days)
          : null;
    if (reminder === "missing_due_date") {
      missingDueDate.push({
        accountId: account.id,
        connectorId: account.connectorId,
        name: `${account.institutionName ?? ""}信用卡`,
        currency: account.currency,
        asOfAt: account.asOfAt ?? undefined,
        stale: isSnapshotStale(account.asOfAt, now),
      });
    } else if (reminder) {
      if (upcomingDays != null) {
        // 清單只比對所選期間的款項，不用帳單總額推斷未知的剩餘應繳。
        const offset = reminder.daysUntilDue;
        if (offset == null || offset < 0 || offset > days) continue;
        if (reminder.kind === "card") {
          if (reminder.state === "confirm") reminder.amount = undefined;
          else if (
            reminder.paidAmount == null &&
            reminder.statementAmount != null
          ) {
            reminder.amount = undefined;
            reminder.estimatedBalance = true;
          }
        }
      }
      reminders.push(reminder);
    }
  }
  const summary = applyPaymentAccounts(
    reminders,
    accounts,
    now,
    ratesToTwd,
    upcomingDebits,
  );
  const byPriority = (a: PaymentReminder, b: PaymentReminder) =>
    STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state] ||
    (a.daysUntilDue ?? -Infinity) - (b.daysUntilDue ?? -Infinity);
  return {
    ...(upcomingDebits.length && {
      recurringShortfalls: summary.recurringShortfalls,
    }),
    reminders: summary.reminders.sort(byPriority),
    covered: summary.covered.sort(byPriority),
    missingDueDate,
  };
}

export function describeDueDay(reminder: PaymentReminder) {
  const days = reminder.daysUntilDue;
  const verb = reminder.kind === "loan" ? "扣款" : "到期";
  if (days === undefined) return "";
  if (days < 0) return "已過繳款期限";
  if (days === 0) return `今天${verb}`;
  if (days === 1) return `明天${verb}`;
  return `${days} 天後${verb}`;
}
