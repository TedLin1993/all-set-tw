import { REFUND_MATCH_WINDOW_DAYS } from "./refund-matching";
import {
  bankTransactionDaySql,
  bankTransactionsInRangesSql,
} from "./repository";
import type { ClassificationResult } from "../classification/service";

export type BankResult = {
  classification: ClassificationResult;
  excludedFromCalculation: boolean;
  stalePending?: boolean;
};

export type BankMatch = {
  id: string;
  type:
    "transfer" | "credit_offset" | "refund" | "refund_offset" | "card_payment";
  peer?: string;
  bill?: string;
};

/** 首尾皆包含的交易日範圍。 */
export type DayRange = { from: string; to: string };

const LAST_DAY = "9999-12-31";

// 版號與異動日在同一個 SQL 讀取，避免漏掉兩次查詢之間的寫入。
export async function pendingRevision(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT revision, dirty_from AS start,
        (SELECT json_group_array(day) FROM bank_result_dirty_days) AS days
      FROM bank_result_state WHERE id=1 AND revision <> published`,
    )
    .first<{ revision: number; start: string; days: string }>();
  return row && { ...row, days: JSON.parse(row.days) as string[] };
}

const billWindowsSql = `bills AS (
   SELECT CASE WHEN due IS NULL OR closing<=due THEN closing ELSE date(due,'-25 days') END AS first,
     coalesce(date(due,'+7 days'),date(closing,'+35 days')) AS last
   FROM (SELECT date(substr(statement_closing_date,1,10)) AS closing, date(substr(payment_due_date,1,10)) AS due
     FROM credit_card_bills)
 )`;

/**
 * 需要重算的交易日範圍，null 代表全部。
 * 來源異動由起點算到最後，單筆分類與計算偏好只算異動日前後，兩者合併後一起重算。
 */
export async function pendingRanges(
  db: D1Database,
  { start, days }: { start: string; days: string[] },
  span: number,
): Promise<DayRange[] | null> {
  if (!start) return null;
  const ranges = days.length ? await rangesAroundDays(db, days, span) : [];
  if (start < LAST_DAY) {
    const from = await resultStartDay(db, start, span);
    if (!from) return null;
    ranges.push({ from, to: LAST_DAY });
  }
  const merged: DayRange[] = [];
  for (const range of ranges.sort((a, b) => a.from.localeCompare(b.from))) {
    const last = merged.at(-1);
    if (!last || range.from > last.to) merged.push(range);
    else if (range.to > last.to) last.to = range.to;
  }
  return merged;
}

// 往前涵蓋跨日卡費與相關帳期，往後另涵蓋可沿用該筆分類的退款。
async function rangesAroundDays(db: D1Database, days: string[], span: number) {
  const { results } = await db
    .prepare(
      `WITH ${billWindowsSql}
 SELECT min(date(d.value,?2), coalesce(min(first),?5)) AS "from",
   max(date(d.value,?4), coalesce(max(last),'')) AS "to"
 FROM json_each(?1) d
 LEFT JOIN bills ON first <= date(d.value,?3) AND last >= date(d.value,?2)
 GROUP BY d.value`,
    )
    .bind(
      JSON.stringify(days),
      `-${span + 2} days`,
      `+${span + 2} days`,
      `+${REFUND_MATCH_WINDOW_DAYS + 2} days`,
      LAST_DAY,
    )
    .all<DayRange>();
  return results;
}

// 跨日卡費與舊授權可能早於異動日，退款則只往後影響。
// 既有配對查詢仍負責載入範圍外的消費、競爭扣款與入帳。
async function resultStartDay(db: D1Database, start: string, span: number) {
  // 來源日期可能帶時區，保留兩天以涵蓋 UTC 與台北交易日的差異。
  const row = await db
    .prepare(
      `WITH bounds AS (
   SELECT date(?1, ?2) AS day
 ), ${billWindowsSql}
 SELECT min(day) AS day FROM (
   SELECT day FROM bounds UNION ALL
   SELECT min(first) FROM bills WHERE last >= (SELECT day FROM bounds)
   UNION ALL
   SELECT min(${bankTransactionDaySql}) FROM bank_transactions txn
     INDEXED BY idx_bank_results_pending
     WHERE status='pending' AND matched_transaction_id IS NULL
 )`,
    )
    .bind(start, `-${span + 2} days`)
    .first<string>("day");
  return row ?? "";
}

// 每個 statement 都檢查同一版號。讀取期間若另一個同步或設定寫入，整批不發布。
export async function publishBankResults(
  db: D1Database,
  revision: number,
  ranges: DayRange[] | null,
  rows: (BankResult & { id: string })[],
  matches: BankMatch[],
) {
  const current =
    "EXISTS (SELECT 1 FROM bank_result_state WHERE id=1 AND revision=?1 AND published<>revision)";
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += 250) {
    const data = rows
      .slice(i, i + 250)
      .map(
        ({ id, classification: c, excludedFromCalculation, stalePending }) => [
          id,
          c.categoryId,
          c.source,
          c.ruleId,
          c.excludedFromCalculation,
          !!c.refund,
          excludedFromCalculation,
          !!stalePending,
        ],
      );
    statements.push(
      db
        .prepare(
          `INSERT INTO bank_transaction_results
      (transaction_id,category_id,classification_source,classification_rule_id,classification_excluded,is_refund,excluded_from_calculation,stale_pending)
      SELECT value->>0,value->>1,value->>2,value->>3,value->>4,value->>5,value->>6,value->>7 FROM json_each(?2) WHERE ${current}
      ON CONFLICT(transaction_id) DO UPDATE SET
        category_id=excluded.category_id, classification_source=excluded.classification_source,
        classification_rule_id=excluded.classification_rule_id, classification_excluded=excluded.classification_excluded,
        is_refund=excluded.is_refund, excluded_from_calculation=excluded.excluded_from_calculation, stale_pending=excluded.stale_pending
      WHERE (category_id,classification_source,classification_rule_id,classification_excluded,is_refund,excluded_from_calculation,stale_pending)
        IS NOT (excluded.category_id,excluded.classification_source,excluded.classification_rule_id,excluded.classification_excluded,excluded.is_refund,excluded.excluded_from_calculation,excluded.stale_pending)`,
        )
        .bind(revision, JSON.stringify(data)),
    );
  }
  const links = JSON.stringify(matches);
  statements.push(
    // 分成兩段才能各自使用索引，避免每次重算都掃描全部交易。
    db
      .prepare(
        `DELETE FROM bank_transaction_results WHERE ${current} AND transaction_id IN
      (SELECT t.id FROM bank_accounts a
         CROSS JOIN bank_transactions t ON t.connector_id=a.connector_id AND t.account_id=a.id
         WHERE a.canonical_account_id IS NOT NULL
       UNION ALL
       SELECT id FROM bank_transactions WHERE matched_transaction_id IS NOT NULL AND status='pending')`,
      )
      .bind(revision),
    db
      .prepare(
        `DELETE FROM bank_transaction_matches WHERE ${current}
      AND (?3 IS NULL OR transaction_id IN (SELECT txn.id FROM json_each(?3) r ${bankTransactionsInRangesSql}))
      AND (transaction_id, match_type) NOT IN
      (SELECT value->>'id',value->>'type' FROM json_each(?2))`,
      )
      .bind(revision, links, ranges && JSON.stringify(ranges)),
    db
      .prepare(
        `INSERT INTO bank_transaction_matches (transaction_id,match_type,peer_transaction_id,bill_id)
      SELECT value->>'id',value->>'type',value->>'peer',value->>'bill' FROM json_each(?2) WHERE ${current}
      ON CONFLICT(transaction_id,match_type) DO UPDATE SET peer_transaction_id=excluded.peer_transaction_id, bill_id=excluded.bill_id
      WHERE peer_transaction_id IS NOT excluded.peer_transaction_id OR bill_id IS NOT excluded.bill_id`,
      )
      .bind(revision, links),
    db
      .prepare(`DELETE FROM bank_result_dirty_days WHERE ${current}`)
      .bind(revision),
    db
      .prepare(
        "UPDATE bank_result_state SET published=revision, dirty_from='9999-12-31' WHERE id=1 AND revision=? AND published<>revision",
      )
      .bind(revision),
  );
  await db.batch(statements);
}
