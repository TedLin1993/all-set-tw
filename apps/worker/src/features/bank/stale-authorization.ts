import { STALE_CARD_AUTHORIZATION_MAX_DAYS } from "@taiwan-fin-hub/shared";

export type StaleAuthorizationCandidate = {
  id: string;
  accountId: string;
  accountType?: string | null;
  status: string;
  authorizedAt?: string | null;
  postedDate?: string | null;
};

export function taipeiDay(value: string | null | undefined) {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) &&
      new Date(timestamp).toISOString().slice(0, 10) === value
      ? value
      : undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : undefined;
}

/**
 * 所有信用卡來源統一：只有尚未請款的即時授權為 pending，已請款未出帳與帳單明細皆為 posted。
 */
export function isCardAuthorizationPending(
  transaction: Pick<StaleAuthorizationCandidate, "accountType" | "status">,
) {
  return (
    transaction.status === "pending" && transaction.accountType === "credit"
  );
}

/** 依帳戶最新快照時間與最新已入帳交易日，決定各帳戶已同步到的台北日期。 */
export function resolveSyncedDayByAccountId(
  accounts: ReadonlyArray<{ id: string; asOfAt?: string | null }>,
  latestPostedDayByAccountId: ReadonlyMap<string, string>,
) {
  const result = new Map<string, string>();
  for (const account of accounts) {
    const snapshotDay = taipeiDay(account.asOfAt);
    const postedDay = taipeiDay(latestPostedDayByAccountId.get(account.id));
    const latest =
      snapshotDay && postedDay
        ? snapshotDay >= postedDay
          ? snapshotDay
          : postedDay
        : (snapshotDay ?? postedDay);
    if (latest) result.set(account.id, latest);
  }
  return result;
}

/**
 * 找出超過 STALE_CARD_AUTHORIZATION_MAX_DAYS 天仍未入帳的信用卡即時授權 ID。
 * 以該帳戶已同步到的基準日（而非系統當下日期）比較，避免停更太久時誤判未同步的授權。
 */
export function findStaleCardAuthorizationIds(
  transactions: ReadonlyArray<StaleAuthorizationCandidate>,
  syncedDayByAccountId: ReadonlyMap<string, string>,
) {
  const staleIds = new Set<string>();
  for (const transaction of transactions) {
    if (!isCardAuthorizationPending(transaction)) continue;
    const authDay = taipeiDay(
      transaction.authorizedAt ?? transaction.postedDate,
    );
    const syncedDay = syncedDayByAccountId.get(transaction.accountId);
    if (!authDay || !syncedDay) continue;
    const ageDays = (Date.parse(syncedDay) - Date.parse(authDay)) / 86_400_000;
    if (ageDays > STALE_CARD_AUTHORIZATION_MAX_DAYS) {
      staleIds.add(transaction.id);
    }
  }
  return staleIds;
}
