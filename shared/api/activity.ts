export interface ActivityBoundsResponse {
  /** 最早一筆活動的台北月份（YYYY-MM），沒有活動時為 null。 */
  earliestMonth: string | null;
}

export const RECURRING_INTERVALS = [1, 2, 3, 6, 12] as const;
export const RECURRING_KINDS = ["固定轉帳", "生活帳單", "訂閱服務"] as const;
export interface ManualRecurringInput {
  transactionId?: string;
  name: string;
  amount: number;
  interval: number;
  kind: (typeof RECURRING_KINDS)[number];
  next: string;
  accountId: string | null;
}
export interface RecurringPreference {
  kind?: ManualRecurringInput["kind"] | null;
  manualId?: string | null;
  distinctId?: string | null;
  name?: string | null;
  excluded?: boolean;
  /** 決定所對應的最後扣款日，恢復扣款後不再生效。 */
  cancelledAt?: string | null;
}
export type RecurringPreferences = Record<string, RecurringPreference>;
export interface RecurringPreferenceUpdate {
  key: string;
  changes: RecurringPreference;
  onlyIfMissing?: boolean;
}

type RecurringCharge = {
  accountId?: string;
  currency?: string;
  transactionId?: string;
  date: string;
  amount: number;
  pending: boolean;
};
export type RecurringPeriodInput = {
  key: string;
  due: string;
  transactionId: string;
  decisionId?: number;
  undo?: boolean;
};
export type RecurringExpense = {
  day?: number;
  lastDecision?: RecurringPeriodInput & { decisionId: number };
  matchOnly?: boolean;
  accountId: string | null;
  manual?: boolean;
  anchor?: string;
  /** 合併的手動項目 ID。 */
  mergedKey?: string;
  /** 從交易建立時保留關聯，即使原交易已超出分析區間。 */
  sourceTransactionId?: string;
  originalName?: string;
  key: string;
  name: string;
  kind: ManualRecurringInput["kind"];
  currency: string;
  /** 每期採用一筆，供預估及追蹤狀態判斷。 */
  history: RecurringCharge[];
  /** 同期其餘符合條件的扣款，僅供明細顯示。 */
  additionalCharges?: RecurringCharge[];
  interval: number;
  next: string;
  amount: number;
  variable: boolean;
  stopped: boolean;
  sourceConflict?: boolean;
  priceChanged: boolean;
  duplicate: boolean;
};

export interface RecurringExpensesResponse {
  suggestions: { manualKey: string; autoKey: string }[];
  analyzedAt: string;
  today: string;
  preferences: RecurringPreferences;
  active: RecurringExpense[];
  paused: RecurringExpense[];
  excluded: RecurringExpense[];
  totals: Record<RecurringExpense["kind"], number>;
  monthly: number;
  remaining: number;
  count: number;
  missing: string[];
}
