import type { SyncWriteRecord } from "../../features/sync/persistence";
import {
  cardAuthorizationLinkStatements,
  mergeCardTransactionRows,
  reuseMatchedCardTargets,
  type CardTransactionRow,
} from "../../features/sync/card-authorization-write";
import {
  matchCardAuthorizations,
  matchCrossDayCardAuthorizations,
  type CardAuthorizationLink,
} from "../../features/sync/card-authorization-matching";

export type EsunCardRow = CardTransactionRow;

export type EsunAuthorizationLink = CardAuthorizationLink;

const CARD_SOURCE_PATTERN = "%:credit:esun:%";

function isRealtimeAuthorization(row: EsunCardRow) {
  let feed: unknown;
  try {
    feed = (JSON.parse(row.raw_payload || "{}") as { esunFeed?: unknown })
      .esunFeed;
  } catch {
    feed = undefined;
  }
  if (feed === "realtime") return true;
  if (feed === "history") return false;
  // Rows written before the feed marker existed: only realtime records carry
  // an authorization clock while still unposted.
  return (
    row.status === "pending" && /T\d{2}:\d{2}/.test(row.authorized_at ?? "")
  );
}

function esunCardId(row: EsunCardRow) {
  if (typeof row.card_last4 === "string" && /^\d{4}$/.test(row.card_last4)) {
    return row.card_last4;
  }
  return (
    row.source_id.match(/:credit:esun:(\d{4}):/)?.[1] ??
    row.account_id.match(/:credit:esun:(\d{4})$/)?.[1]
  );
}

/**
 * 舊實體卡交易遷移至共用帳戶時保留原 id；重同步以相同 (account_id, source_id)
 * 寫入時對齊既有 id，讓授權重導向與配對操作命中同一筆資料。
 */
function alignStoredEsunTransactionIds(
  stored: EsunCardRow[],
  records: SyncWriteRecord[],
) {
  const byConflictKey = new Map(
    stored.map((row) => [`${row.account_id}\0${row.source_id}`, row.id]),
  );
  return records.map((record) => {
    if (
      record.entityType !== "bank_transaction" ||
      record.payload.connector_id !== "esun"
    ) {
      return record;
    }
    const existingId = byConflictKey.get(
      `${String(record.payload.account_id ?? "")}\0${String(record.payload.source_id ?? "")}`,
    );
    if (!existingId || existingId === record.recordKey) return record;
    return {
      ...record,
      recordKey: existingId,
      payload: {
        ...record.payload,
        id: existingId,
      },
    };
  });
}

// Realtime and statement feeds name the same purchase differently (payment
// channel vs. merchant), so pairing relies on card, day, currency and amount.
export function matchEsunAuthorizations(
  rows: EsunCardRow[],
): EsunAuthorizationLink[] {
  const targeted = new Set(
    rows.map((row) => row.matched_transaction_id).filter(Boolean),
  );
  // 僅在確認只有單一張實體卡時，讓缺卡號的授權在配對期退回該卡號；多卡有歧義時略過配對。
  const knownCardIds = new Set(
    rows.map(esunCardId).filter((id): id is string => Boolean(id)),
  );
  const singleCardFallback =
    knownCardIds.size === 1 ? [...knownCardIds][0] : undefined;
  const candidate = (row: EsunCardRow) => ({
    id: row.id,
    sourceId: row.source_id,
    accountId: row.account_id,
    cardId: esunCardId(row) ?? singleCardFallback,
    authorizedAt: row.authorized_at,
    amount: row.amount,
    currency: row.currency,
  });
  const realtime = rows.filter(
    (row) =>
      row.status === "pending" &&
      !row.matched_transaction_id &&
      isRealtimeAuthorization(row),
  );
  const history = rows.filter((row) => !isRealtimeAuthorization(row));
  // Rows stored by older versions can still be pending history. Attach realtime
  // to those rows first so a later posted name cannot leave a second pending
  // copy visible.
  const pendingLinks = matchCardAuthorizations(
    realtime.map(candidate),
    history
      .filter((row) => row.status === "pending" && !targeted.has(row.id))
      .map(candidate),
  );
  const usedRealtime = new Set(pendingLinks.map((link) => link.id));
  const realtimeLinks = [
    ...pendingLinks,
    ...matchCardAuthorizations(
      realtime.filter((row) => !usedRealtime.has(row.id)).map(candidate),
      history
        .filter((row) => row.status === "posted" && !targeted.has(row.id))
        .map(candidate),
    ),
  ];
  const byTarget = new Map(realtimeLinks.map((link) => [link.posted, link]));
  const historicalPending = history
    .filter((row) => row.status === "pending")
    .map((row) => ({
      ...row,
      authorized_at: byTarget.get(row.id)?.authorizedAt ?? row.authorized_at,
    }));
  const newTargets = new Set(realtimeLinks.map((link) => link.posted));
  const historyLinks = matchCardAuthorizations(
    historicalPending
      .filter((row) => !row.matched_transaction_id)
      .map(candidate),
    history
      .filter(
        (row) =>
          row.status === "posted" &&
          !targeted.has(row.id) &&
          !newTargets.has(row.id),
      )
      .map(candidate),
  );
  // Pre-authorized purchases appear in the history feed on the capture day.
  // Pair the remaining realtime rows only after every same-day link is known.
  const linkedRealtime = new Set(realtimeLinks.map((link) => link.id));
  const usedHistory = new Set([
    ...newTargets,
    ...historyLinks.map((link) => link.posted),
  ]);
  const crossDayLinks = matchCrossDayCardAuthorizations(
    realtime.filter((row) => !linkedRealtime.has(row.id)).map(candidate),
    history
      .filter((row) => !targeted.has(row.id) && !usedHistory.has(row.id))
      .map(candidate),
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return [
    ...realtimeLinks,
    ...crossDayLinks,
    ...historyLinks,
    // A newly arrived realtime clock/preference must reach an established
    // history→posted link as well, without changing that relationship.
    ...historicalPending
      .filter((row) => row.matched_transaction_id && byTarget.has(row.id))
      .map((row) => ({
        id: row.id,
        posted: row.matched_transaction_id!,
        authorizedAt: row.authorized_at,
      })),
    // Likewise move a cross-day preference along that established link.
    ...crossDayLinks.flatMap((link) => {
      const posted = byId.get(link.posted)?.matched_transaction_id;
      return posted ? [{ id: link.posted, posted, authorizedAt: null }] : [];
    }),
  ];
}

export async function prepareEsunAuthorizationWrite(
  db: D1Database,
  records: SyncWriteRecord[],
) {
  const stored = (
    await db
      .prepare(
        `SELECT * FROM bank_transactions WHERE connector_id = 'esun' AND source_id LIKE ?`,
      )
      .bind(CARD_SOURCE_PATTERN)
      .all<EsunCardRow>()
  ).results;
  const alignedRecords = alignStoredEsunTransactionIds(stored, records);
  const preparedRecords = reuseMatchedCardTargets(stored, alignedRecords);
  const incoming = preparedRecords.filter(
    (record) =>
      record.entityType === "bank_transaction" &&
      record.payload.connector_id === "esun" &&
      String(record.payload.source_id).includes(":credit:esun:"),
  );
  const rows = mergeCardTransactionRows(stored, incoming);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const links = matchEsunAuthorizations(rows);
  const realtimeLinks = links.filter((link) =>
    isRealtimeAuthorization(byId.get(link.id)!),
  );
  const historyLinks = links.filter(
    (link) => !isRealtimeAuthorization(byId.get(link.id)!),
  );
  return {
    records: preparedRecords,
    afterPromoteStatements: [
      ...cardAuthorizationLinkStatements(db, "esun", realtimeLinks),
      ...cardAuthorizationLinkStatements(db, "esun", historyLinks),
    ],
  };
}
