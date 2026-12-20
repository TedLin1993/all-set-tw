import type { BankTransaction } from "../financial-types";
import { mergeLegacyTransactionStatements } from "../../features/sync/transaction-merge";

const MAX_BIND_PARAMETERS = 90;

/**
 * Restore the source-of-truth unpaid state for explicitly identified current
 * Cathay statements. Shared persistence intentionally keeps an existing paid
 * value sticky, so this repair must run after promotion and remain narrowly
 * scoped to the current sync result.
 */
export function reconcileCathayUnpaidCurrentBillStatements(
  db: D1Database,
  billIds: string[],
): D1PreparedStatement[] {
  if (billIds.length === 0) return [];

  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < billIds.length; offset += MAX_BIND_PARAMETERS) {
    const ids = billIds.slice(offset, offset + MAX_BIND_PARAMETERS);
    const placeholders = ids.map(() => "?").join(", ");
    statements.push(
      db
        .prepare(
          `UPDATE credit_card_bills
           SET is_paid = 0
           WHERE connector_id = 'cathaybk'
             AND is_paid = 1
             AND id IN (${placeholders})`,
        )
        .bind(...ids),
    );
  }
  return statements;
}

/** 本次同步未再回報的國泰貸款帳戶標記為停用（例如已清償），保留歷史資料。 */
export function deactivateMissingCathayLoanAccountsStatement(
  db: D1Database,
  activeSourceIds: readonly string[],
  now: string,
) {
  return db
    .prepare(
      `UPDATE bank_accounts
       SET inactive_at = ?, updated_at = ?
       WHERE connector_id = 'cathaybk'
         AND account_type = 'loan'
         AND source_id LIKE 'loan:cathaybk:%'
         AND inactive_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM json_each(?) active
           WHERE active.value = bank_accounts.source_id
         )`,
    )
    .bind(now, now, JSON.stringify(activeSourceIds));
}

type Transaction = Omit<BankTransaction, "id" | "connectorId">;
interface StoredDeposit {
  source_id: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  authorized_at: string | null;
}

function groupByKey<T>(items: T[], keyOf: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return groups;
}

function groupKey(sourceId: string) {
  return sourceId.replace(/ {2,}/g, " ").replace(/:\d+$/, "");
}

// 有歧義時不遷移。先保留 ID 與摘要皆相符的明細，其餘按舊版原摘要編號。
function originalDepositKeys(current: Transaction[], stored: StoredDeposit[]) {
  const existing = new Map(
    stored.map((row) => [row.source_id, row.description]),
  );
  const used = new Set(
    current
      .filter((tx) => existing.get(tx.sourceId) === tx.description)
      .map((tx) => tx.sourceId),
  );
  return current.map((tx) => {
    if (existing.get(tx.sourceId) === tx.description) return tx;
    const key = [tx.postedDate, tx.accountId, tx.amount, tx.description].join(
      ":",
    );
    let occurrence = 1;
    while (
      used.has(`${key}:${occurrence}`) ||
      (existing.has(`${key}:${occurrence}`) &&
        existing.get(`${key}:${occurrence}`) !== tx.description)
    )
      occurrence++;
    const sourceId = `${key}:${occurrence}`;
    used.add(sourceId);
    return { ...tx, sourceId };
  });
}

export async function prepareCathayDeposits(
  db: D1Database,
  incoming: Transaction[],
) {
  const deposits = incoming.filter((tx) =>
    tx.accountId.startsWith("bank:cathaybk:"),
  );
  if (!deposits.length) return { transactions: incoming, statements: [] };
  const dates = [...new Set(deposits.map((tx) => tx.postedDate))];
  const { results } = await db
    .prepare(
      `
    SELECT source_id, description, created_at, updated_at, authorized_at
    FROM bank_transactions
    WHERE connector_id = 'cathaybk' AND source_id LIKE '____-__-__%:bank:cathaybk:%'
      AND posted_date IN (SELECT value FROM json_each(?))
    ORDER BY created_at`,
    )
    .bind(JSON.stringify(dates))
    .all<StoredDeposit>();

  const history = groupByKey(results, (row) => groupKey(row.source_id));
  const groups = groupByKey(deposits, (tx) => groupKey(tx.sourceId));
  const replacements = new Map<Transaction, Transaction>();
  const rounds: Array<[source: string, target: string][]> = [];
  for (const [key, current] of groups) {
    const stored = history.get(key);
    if (!stored) continue;
    const target = current[0].sourceId;
    const sources = stored.filter((row) => row.source_id !== target);
    // 同批曾共存、時間不同、已有不同序號或多個舊版本缺少精確時間時，不推測配對。
    if (
      current.length > 1 ||
      stored.some(
        (row) =>
          !row.source_id.endsWith(":1") ||
          row.authorized_at !== (current[0].authorizedAt ?? null),
      ) ||
      new Set(stored.map((row) => row.created_at)).size < stored.length ||
      new Set(stored.map((row) => row.updated_at)).size < stored.length ||
      (sources.length > 1 && (current[0].authorizedAt?.length ?? 0) <= 10)
    ) {
      originalDepositKeys(current, stored).forEach((tx, i) =>
        replacements.set(current[i], tx),
      );
      continue;
    }
    sources.forEach((row, index) => {
      (rounds[index] ??= []).push([row.source_id, target]);
    });
  }

  // 每輪每個目標只接收一筆，批次內重新核對交易與使用者設定，避免多對一被拒絕。
  const statements = rounds.flatMap((pairs) =>
    mergeLegacyTransactionStatements(
      db,
      `
    SELECT a.id AS old_id, b.id AS new_id FROM json_each(?) pair
    JOIN bank_transactions a ON a.connector_id = 'cathaybk' AND a.source_id = json_extract(pair.value, '$[0]')
    JOIN bank_transactions b ON b.connector_id = a.connector_id AND b.account_id = a.account_id
      AND b.source_id = json_extract(pair.value, '$[1]')
      AND b.currency = a.currency AND b.posted_date = a.posted_date AND b.amount = a.amount
      AND b.authorized_at IS a.authorized_at AND b.created_at <> a.created_at`,
      JSON.stringify(pairs),
    ),
  );
  return {
    transactions: incoming.map((tx) => replacements.get(tx) ?? tx),
    statements,
  };
}
