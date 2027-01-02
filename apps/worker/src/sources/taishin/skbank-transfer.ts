import { bankDepositHistoryRebuildStatements } from "../../features/net-worth/service";
import type { SyncWriteRecord } from "../../features/sync/persistence";
import { bankBalanceSnapshotRecord } from "../../features/sync/record-mapper";
import type { BankAccount } from "../financial-types";

/** 新光併入台新的時間（台北 2027-01-01 零時）；之後才出現的台新帳戶可能是新光轉入。 */
const MERGED_AT = "2026-12-31T16:00:00.000Z";

type SkbankAccount = {
  id: string;
  sourceId: string;
  accountType: string | null;
  currency: string;
  balance: number | null;
};

const isDemandDeposit = (accountType?: string | null) =>
  accountType === "checking" || accountType === "savings";

/**
 * 停用已由台新接手的新光帳戶，避免同一筆存款計算兩次。轉入後帳號全換，無法逐一對應，
 * 因此以「台新在合併後出現同幣別活存」判斷；餘額已是 0 的帳戶停用後不影響金額，直接停用。
 * 仍有餘額的定存與信用卡無法確認台新是否已接手，保留不動。交易與較早的餘額都不變。
 */
export async function prepareSkbankTransferWrite(
  db: D1Database,
  taishinAccounts: Array<
    Pick<BankAccount, "sourceId" | "accountType" | "currency">
  >,
  now: string,
): Promise<{
  records: SyncWriteRecord[];
  afterPromoteStatements: D1PreparedStatement[];
}> {
  const { results: skbankAccounts } = await db
    .prepare(
      `SELECT a.id, a.source_id AS sourceId, a.account_type AS accountType, a.currency,
         (SELECT b.balance FROM bank_balance_snapshots b WHERE b.account_id = a.id
          ORDER BY b.as_of_at DESC, b.updated_at DESC LIMIT 1) AS balance
       FROM bank_accounts a
       WHERE a.connector_id = 'skbank' AND a.inactive_at IS NULL`,
    )
    .all<SkbankAccount>();
  if (skbankAccounts.length === 0)
    return { records: [], afterPromoteStatements: [] };

  const { results: stored } = await db
    .prepare(
      `SELECT source_id AS sourceId, created_at AS createdAt
       FROM bank_accounts WHERE connector_id = 'taishin'`,
    )
    .all<{ sourceId: string; createdAt: string }>();
  const createdAt = new Map(
    stored.map((account) => [account.sourceId, account.createdAt]),
  );
  // 各幣別最早由台新接手的時間；舊帳戶的餘額從那時起歸零。
  const takenOverAt = new Map<string, string>();
  for (const account of taishinAccounts) {
    if (!isDemandDeposit(account.accountType)) continue;
    const since = createdAt.get(account.sourceId) ?? now;
    const earliest = takenOverAt.get(account.currency);
    if (since >= MERGED_AT && (!earliest || since < earliest))
      takenOverAt.set(account.currency, since);
  }

  const retiredIds: string[] = [];
  const records: SyncWriteRecord[] = [];
  let historyFrom: string | undefined;
  for (const account of skbankAccounts) {
    if (account.balance === 0) {
      retiredIds.push(account.id);
      continue;
    }
    const asOfAt = takenOverAt.get(account.currency);
    if (!asOfAt || !isDemandDeposit(account.accountType)) continue;
    retiredIds.push(account.id);
    records.push(
      bankBalanceSnapshotRecord(
        "skbank",
        {
          accountId: account.sourceId,
          sourceId: `${account.sourceId}:transferred_to_taishin`,
          balance: 0,
          currency: account.currency,
          asOfAt,
          raw: { reason: "transferred_to_taishin" },
        },
        now,
      ),
    );
    const day = asOfAt.slice(0, 10);
    if (!historyFrom || day < historyFrom) historyFrom = day;
  }
  if (retiredIds.length === 0)
    return { records: [], afterPromoteStatements: [] };
  return {
    records,
    afterPromoteStatements: [
      db
        .prepare(
          `UPDATE bank_accounts SET inactive_at = ?1, updated_at = ?1
           WHERE id IN (SELECT value FROM json_each(?2))`,
        )
        .bind(now, JSON.stringify(retiredIds)),
      ...(historyFrom
        ? bankDepositHistoryRebuildStatements(db, historyFrom, now)
        : []),
    ],
  };
}
