import { sourceSyncErrorOf } from "./sync-error";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  bankSyncItems,
  bankItemLabel,
  type BankSyncItem,
  type ConnectorId,
} from "@taiwan-fin-hub/shared";
import type { SyncResult } from "./types";

type State = {
  supported: BankSyncItem[];
  disabled: BankSyncItem[];
  failed: Map<BankSyncItem, string>;
  saved: Set<BankSyncItem>;
  noCard: boolean;
};
const scope = new AsyncLocalStorage<State>();

export function enabledItem(item: BankSyncItem) {
  return !scope.getStore()?.disabled.includes(item);
}
export function confirmedNoCard() {
  const state = scope.getStore();
  if (state) state.noCard = true;
}
export function failedItem(item: BankSyncItem, reason = "查詢失敗") {
  const state = scope.getStore();
  if (state && enabledItem(item) && !state.failed.has(item))
    state.failed.set(item, reason);
}
export function shouldWriteItem(item: BankSyncItem) {
  return (
    !(item === "credit" && scope.getStore()?.noCard) &&
    enabledItem(item) &&
    !scope.getStore()?.failed.has(item)
  );
}

// A section can be discarded only inside an observed bank run. Authentication
// and transport-wide failures must still reach the connector's login handler.
export async function queryItem<T>(
  item: BankSyncItem,
  query: () => Promise<T>,
  empty: T,
): Promise<T> {
  if (!enabledItem(item)) return empty;
  try {
    return await query();
  } catch (error) {
    const source = sourceSyncErrorOf(error);
    if (
      source?.needsUserAction ||
      source?.retryAfterSeconds ||
      !scope.getStore() ||
      !(error instanceof Error) ||
      /auth|verif|credential|captcha|otp|session|logout|login|abort|disconnect|capacity|target closed|登入|授權|驗證|登出|連線中斷|密碼|逾期|401|403/i.test(
        error.constructor.name + " " + error.name + " " + error.message,
      )
    )
      throw error;
    failedItem(item);
    return empty;
  }
}

export function selectBankItems(result: Partial<SyncResult<unknown>>) {
  const state = scope.getStore();
  if (!state) return;
  const excluded = new Set<string>();
  const accounts = result.bankAccounts ?? [];
  const hasCardData =
    accounts.some((a) => a.accountType === "credit") ||
    Boolean(result.creditCardBills?.length);
  if (state.noCard && hasCardData)
    failedItem("credit", "無卡回覆與帳務資料不一致");
  if (
    state.supported.includes("credit") &&
    enabledItem("credit") &&
    !state.noCard &&
    !hasCardData
  )
    failedItem("credit", "未取得資料，無法確認是否持卡");
  result.bankAccounts = accounts.filter((a) => {
    const item =
      a.accountType === "credit"
        ? "credit"
        : a.accountType === "loan"
          ? "loan"
          : a.currency !== "TWD" && state.supported.includes("foreign")
            ? "foreign"
            : "deposit";
    if (!shouldWriteItem(item)) {
      excluded.add(a.sourceId);
      return false;
    }
    state.saved.add(item);
    return true;
  });
  if (!shouldWriteItem("credit")) {
    result.creditCardBills = [];
    result.cardUnbilledComplete = false;
  }
  if (excluded.size) {
    result.bankBalanceSnapshots = result.bankBalanceSnapshots?.filter(
      (row) => !excluded.has(row.accountId),
    );
    result.bankTransactions = result.bankTransactions?.filter(
      (row) => !excluded.has(row.accountId),
    );
  }
}

export class BankIncompleteError extends Error {
  constructor(
    message: string,
    readonly partial: boolean,
  ) {
    super(message);
  }
  toSyncError() {
    return {
      status: 502 as const,
      code: this.partial ? ("SYNC_PARTIAL" as const) : ("SYNC_FAILED" as const),
      needsUserAction: false,
    };
  }
}

export async function withBankItems<T>(
  id: ConnectorId,
  disabled: BankSyncItem[],
  task: () => Promise<T>,
  onSaved?: (result: T) => void,
) {
  const state: State = {
    supported: bankSyncItems(id),
    disabled,
    failed: new Map(),
    saved: new Set(),
    noCard: false,
  };
  return scope.run(state, async () => {
    const result = await task();
    onSaved?.(result);
    if (state.failed.size) {
      const partial = state.saved.size > 0;
      const saved = [...state.saved]
        .map((item) => bankItemLabel[item])
        .join("、");
      const errors = [...state.failed]
        .map(([item, reason]) => bankItemLabel[item] + "：" + reason)
        .join("；");
      throw new BankIncompleteError(
        (partial ? "部分成功，已更新" + saved + "。" : "同步失敗。") +
          errors +
          "。失敗項目保留原有資料。",
        partial,
      );
    }
    return result;
  });
}
