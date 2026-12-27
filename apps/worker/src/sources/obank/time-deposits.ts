import type { SyncResult } from "../types";
import type { BankAccount, BankTransaction } from "../financial-types";
import {
  bankBalanceSnapshotRecord,
  bankTransactionRecord,
} from "../../features/sync/record-mapper";
import type { SyncWriteRecord } from "../../features/sync/persistence";
import { isObankAccountMemo, obankMemo } from "./protocol";

type Account = Omit<BankAccount, "id" | "connectorId">;
type Transaction = Omit<BankTransaction, "id" | "connectorId">;
/** 本次清單沒有的存單，餘額與時間取自最後一次有本金的快照。 */
type PreviousDeposit = {
  sourceId: string;
  currency: string;
  balance: number;
  asOfAt: string;
  inactiveAt?: string | null;
};
/** 已確認的存單與活存交易配對；amount 為活存交易金額（成立為負、轉回為正）。 */
type DepositPair = {
  deposit: string;
  accountId: string;
  transaction: string;
  postedDate: string;
  amount: number;
};

/** 銀行遇假日會提前列出交易並撤下存單，入帳日最多可晚於撤下日的天數。 */
const WITHDRAWAL_POSTING_DAYS = 14;

/** Only a successful, completely parsed account selector may retire deposits. */
export async function prepareObankTimeDepositWrite(
  db: D1Database,
  result: SyncResult<never> & { timeDepositsComplete: true },
  now: string,
) {
  const accounts = result.bankAccounts ?? [];
  const deposits = accounts.filter(
    (account) => account.accountType === "time_deposit",
  );
  const currentIds = new Set(deposits.map((account) => account.sourceId));
  const [previous, paired, stored] = await Promise.all([
    db
      .prepare(
        `SELECT a.source_id AS sourceId, a.currency, a.inactive_at AS inactiveAt,
    b.balance, b.as_of_at AS asOfAt FROM bank_accounts a
    JOIN bank_balance_snapshots b ON b.id = (
      SELECT id FROM bank_balance_snapshots WHERE account_id = a.id AND balance > 0
      ORDER BY as_of_at DESC, updated_at DESC LIMIT 1
    ) WHERE a.connector_id = 'obank' AND a.account_type = 'time_deposit'`,
      )
      .all<PreviousDeposit>(),
    db
      .prepare(
        `SELECT a.source_id AS deposit, d.source_id AS accountId,
    p.source_id AS "transaction", p.posted_date AS postedDate, p.amount
    FROM bank_transactions t
    JOIN bank_accounts a ON a.id = t.account_id
    JOIN bank_transactions p ON p.id = t.transfer_peer_id
    JOIN bank_accounts d ON d.id = p.account_id
    WHERE t.connector_id = 'obank' AND a.account_type = 'time_deposit'
      AND p.connector_id = 'obank'`,
      )
      .all<DepositPair>(),
    db
      .prepare(
        `SELECT p.source_id AS sourceId, d.source_id AS accountId,
    p.posted_date AS postedDate, p.amount, p.currency, p.status
    FROM bank_transactions p
    JOIN bank_accounts d ON d.id = p.account_id
    WHERE p.connector_id = 'obank' AND d.account_type = 'savings'`,
      )
      .all<Transaction>(),
  ]);
  const absent = previous.results.filter(
    (account) => !currentIds.has(account.sourceId),
  );
  const missing = absent.filter((account) => !account.inactiveAt);
  const demandTransactions = result.bankTransactions ?? [];
  const openDeposits = deposits.map((account) => ({
    sourceId: account.sourceId,
    currency: account.currency,
    balance:
      result.bankBalanceSnapshots?.find(
        (snapshot) => snapshot.accountId === account.sourceId,
      )?.balance ?? 0,
    openedDate: account.openedDate,
  }));
  const events = matchObankDepositEvents(
    accounts,
    openDeposits,
    absent,
    // 併入已保存的交易：同額候選滑出回溯範圍後，不能讓剩下的一筆變成唯一候選。
    [
      ...new Map(
        [...stored.results, ...demandTransactions].map((transaction) => [
          transaction.sourceId,
          transaction,
        ]),
      ).values(),
    ],
    now,
    paired.results,
  );
  const transactions = nameObankDepositTransactions(
    demandTransactions,
    [
      ...paired.results,
      ...events.map((event) => ({
        deposit: event.accountId,
        accountId: event.transferPeer!.accountId,
        transaction: event.transferPeer!.sourceId,
        postedDate: event.postedDate!,
        amount: -event.amount,
      })),
    ],
    new Set([...openDeposits, ...absent].map((deposit) => deposit.balance)),
  );
  const records: SyncWriteRecord[] = events.map((transaction) =>
    bankTransactionRecord("obank", transaction, now),
  );
  for (const account of missing) {
    // Zero from the observation time onward; earlier snapshots remain untouched.
    records.push(
      bankBalanceSnapshotRecord(
        "obank",
        {
          accountId: account.sourceId,
          sourceId: `${account.sourceId}:${now}`,
          balance: 0,
          currency: account.currency,
          asOfAt: now,
          raw: { reason: "absent_from_complete_time_deposit_list" },
        },
        now,
      ),
    );
  }
  return {
    records,
    transactions,
    afterPromoteStatements: [
      db
        .prepare(
          `UPDATE bank_accounts SET inactive_at = ?, updated_at = ?
      WHERE connector_id = 'obank' AND account_type = 'time_deposit'
        AND inactive_at IS NULL
        AND source_id NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(now, now, JSON.stringify([...currentIds])),
    ],
  };
}

/** 以銀行起息日比對成立扣款，以存單消失比對本金轉回。同一天、同金額的存單與交易
 * 筆數相同時逐一配對（任何對法結果相同），其他有歧義的情況不配對。轉回日期是活存
 * 入帳日，不代表銀行實際結清日。
 */
export function matchObankDepositEvents(
  accounts: Account[],
  deposits: Array<{
    sourceId: string;
    currency: string;
    balance: number;
    openedDate?: string;
  }>,
  absent: PreviousDeposit[],
  transactions: Transaction[],
  now: string,
  paired: DepositPair[] = [],
): Transaction[] {
  const pairedTransactions = new Set(paired.map((pair) => pair.transaction));
  const findDemand = (currency: string) => {
    const matches = accounts.filter(
      (account) =>
        account.accountType === "savings" && account.currency === currency,
    );
    return matches.length === 1 ? matches[0].sourceId : undefined;
  };
  const findMatches = (
    currency: string,
    amount: number,
    isPostedInRange: (postedDate: string) => boolean,
  ) => {
    const demandId = findDemand(currency);
    if (!demandId) return [];
    return transactions.filter(
      (transaction) =>
        transaction.accountId === demandId &&
        transaction.currency === currency &&
        transaction.status === "posted" &&
        transaction.amount === amount &&
        !pairedTransactions.has(transaction.sourceId) &&
        !!transaction.postedDate &&
        isPostedInRange(transaction.postedDate),
    );
  };

  const candidates: Array<{
    deposit: string;
    kind: "opened" | "withdrawn";
    matches: Transaction[];
  }> = [];
  for (const deposit of deposits) {
    const { sourceId, openedDate } = deposit;
    const alreadyPaired = paired.some(
      (pair) =>
        pair.deposit === sourceId &&
        pair.amount < 0 &&
        pair.postedDate === openedDate,
    );
    if (!(deposit.balance > 0) || !openedDate || alreadyPaired) continue;
    candidates.push({
      deposit: sourceId,
      kind: "opened",
      matches: findMatches(
        deposit.currency,
        -deposit.balance,
        (postedDate) => postedDate === openedDate,
      ),
    });
  }
  for (const deposit of absent) {
    // 只有日期的入帳無法判斷與最後一次看到存單的先後，因此不採用同一天。
    const lastSeenDay = taipeiDay(deposit.asOfAt);
    const lastPostingDay = taipeiDay(
      deposit.inactiveAt ?? now,
      WITHDRAWAL_POSTING_DAYS,
    );
    const alreadyPaired = paired.some(
      (pair) =>
        pair.deposit === deposit.sourceId &&
        pair.amount > 0 &&
        pair.postedDate > lastSeenDay,
    );
    if (!(deposit.balance > 0) || alreadyPaired) continue;
    candidates.push({
      deposit: deposit.sourceId,
      kind: "withdrawn",
      matches: findMatches(
        deposit.currency,
        deposit.balance,
        (postedDate) =>
          postedDate > lastSeenDay && postedDate <= lastPostingDay,
      ),
    });
  }

  return candidates.flatMap(({ deposit, kind, matches }) => {
    if (matches.length === 0) return [];
    const ids = new Set(matches.map((match) => match.sourceId));
    const rivals = candidates.filter((other) =>
      other.matches.some((match) => ids.has(match.sourceId)),
    );
    const interchangeable =
      rivals.length === matches.length &&
      rivals.every(
        (other) =>
          other.matches.length === matches.length &&
          other.matches.every((match) => ids.has(match.sourceId)),
      ) &&
      matches.every((match) => match.postedDate === matches[0].postedDate);
    if (!interchangeable) return [];
    const transaction =
      matches[rivals.findIndex((other) => other.deposit === deposit)];
    return [
      {
        accountId: deposit,
        sourceId: `${deposit}:${kind}:${transaction.postedDate}`,
        postedDate: transaction.postedDate,
        amount: -transaction.amount,
        currency: transaction.currency,
        description:
          kind === "opened" ? "定存成立（本金轉入）" : "定存本金轉回",
        status: "posted" as const,
        transferPeer: {
          accountId: transaction.accountId,
          sourceId: transaction.sourceId,
        },
        raw: {
          derivedFrom: "time_deposit_and_demand_transaction",
          event: kind,
        },
      },
    ];
  });
}

/** 為沒有實際備註的活存交易標示定存用途。利息是推論：同帳戶同日有本金轉回、備註為
 * 「Account」，且金額小於當日本金、也不等於任何存單本金，避免把未配對的本金當成利息。
 */
export function nameObankDepositTransactions(
  transactions: Transaction[],
  pairs: DepositPair[],
  principals: Set<number>,
): Transaction[] {
  const pairByTransaction = new Map(
    pairs.map((pair) => [pair.transaction, pair]),
  );
  return transactions.map((transaction) => {
    const raw = transaction.raw as Record<string, unknown>;
    if (obankMemo(raw)) return transaction;
    const pair = pairByTransaction.get(transaction.sourceId);
    if (pair)
      return {
        ...transaction,
        description: pair.amount < 0 ? "轉入定存" : "定存本金轉回",
      };
    const returned = pairs.filter(
      (other) =>
        other.amount > 0 &&
        other.accountId === transaction.accountId &&
        other.postedDate === transaction.postedDate,
    );
    const isInterest =
      isObankAccountMemo(raw) &&
      transaction.amount > 0 &&
      !principals.has(transaction.amount) &&
      returned.length > 0 &&
      returned.every((other) => transaction.amount < other.amount);
    return isInterest
      ? { ...transaction, description: "定存利息" }
      : transaction;
  });
}

function taipeiDay(timestamp: string, addDays = 0) {
  return new Date(Date.parse(timestamp) + (8 + addDays * 24) * 3600_000)
    .toISOString()
    .slice(0, 10);
}
