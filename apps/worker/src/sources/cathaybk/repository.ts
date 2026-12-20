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

// 同批多筆原本可能各自編為 :1。先保留原摘要對應的 ID，剩餘項目才分配序號。
function preserveDepositIds(incoming: Transaction[], stored: StoredDeposit[]) {
  const available = [...stored];
  const unmatched: Transaction[] = [];
  const result: Transaction[] = [];
  for (const tx of incoming) {
    const index = available.findIndex(
      (row) => row.description === tx.description,
    );
    if (index < 0) {
      unmatched.push(tx);
      continue;
    }
    const [row] = available.splice(index, 1);
    result.push({ ...tx, sourceId: row.source_id });
  }
  // 未能辨識的舊列保留原狀，只為超過既有筆數的明細建立新列。
  const reserved = new Set(stored.map((row) => row.source_id));
  let occurrence = 1;
  for (const tx of unmatched.slice(available.length)) {
    const key = groupKey(tx.sourceId);
    while (reserved.has(`${key}:${occurrence}`)) occurrence++;
    result.push({ ...tx, sourceId: `${key}:${occurrence++}` });
  }
  return result;
}

function ambiguous(rows: StoredDeposit[]) {
  // 同一批次已同時出現，或有多個僅靠日期無法辨別的版本。
  return (
    new Set(rows.map((row) => row.created_at)).size !== rows.length ||
    (rows.length > 1 &&
      rows.some((row) => (row.authorized_at?.length ?? 0) <= 10))
  );
}

export async function prepareCathayDeposits(
  db: D1Database,
  incoming: Transaction[],
) {
  const isDeposit = (tx: Transaction) =>
    tx.accountId.startsWith("bank:cathaybk:");
  const transactions = incoming.filter((tx) => !isDeposit(tx));
  const groups = groupByKey(incoming.filter(isDeposit), (tx) =>
    groupKey(tx.sourceId),
  );

  // 只讀有補位的歷史列、其正規化目標，以及同批多筆可能撞到的舊序號。
  const multiple = [...groups.values()]
    .filter((rows) => rows.length > 1)
    .flatMap((rows) => rows.map((t) => t.sourceId));
  const { results } = await db
    .prepare(
      `WITH RECURSIVE collapsed(original, normalized) AS (
    SELECT source_id, source_id FROM bank_transactions
    WHERE connector_id = 'cathaybk' AND source_id LIKE '____-__-__%:bank:cathaybk:%'
      AND instr(source_id, '  ') > 0
    UNION ALL
    SELECT original, replace(normalized, '  ', ' ') FROM collapsed
    WHERE instr(normalized, '  ') > 0
  )
  SELECT source_id, description, created_at, authorized_at FROM bank_transactions
  WHERE connector_id = 'cathaybk' AND source_id IN (
    SELECT original FROM collapsed UNION SELECT normalized FROM collapsed WHERE instr(normalized,'  ') = 0
    UNION SELECT value FROM json_each(?)
  ) ORDER BY created_at, source_id`,
    )
    .bind(JSON.stringify(multiple))
    .all<StoredDeposit>();

  const history = groupByKey(results, (row) => groupKey(row.source_id));
  const rounds: Array<[source: string, target: string][]> = [];
  for (const [key, rows] of history) {
    const current = groups.get(key) ?? [];
    const versions = groupByKey(rows, (row) =>
      row.source_id.replace(/ {2,}/g, " "),
    );
    if (
      current.length > 1 ||
      current.some((tx) => ambiguous(versions.get(tx.sourceId) ?? []))
    ) {
      transactions.push(...preserveDepositIds(current, rows));
      groups.delete(key);
      continue;
    }
    for (const [normalized, list] of versions) {
      if (ambiguous(list)) continue;
      const active = current.some((tx) => tx.sourceId === normalized);
      const target =
        active || list.some((row) => row.source_id === normalized)
          ? normalized
          : list[0].source_id;
      const sources = list.filter((row) => row.source_id !== target);
      sources.forEach((row, index) => {
        (rounds[index] ??= []).push([row.source_id, target]);
      });
    }
  }
  for (const group of groups.values()) transactions.push(...group);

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
  return { transactions, statements };
}
