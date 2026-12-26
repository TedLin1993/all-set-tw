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

function esunRaw(row: EsunCardRow): { esunFeed?: unknown; acfg?: unknown } {
  try {
    return JSON.parse(row.raw_payload || "{}") ?? {};
  } catch {
    return {};
  }
}

function isRealtimeAuthorization(row: EsunCardRow) {
  const feed = esunRaw(row).esunFeed;
  if (feed === "realtime") return true;
  if (feed === "history") return false;
  // Rows written before the feed marker existed: only realtime records carry
  // an authorization clock while still unposted.
  return (
    row.status === "pending" && /T\d{2}:\d{2}/.test(row.authorized_at ?? "")
  );
}

/** 已請款但尚未結帳的明細。帳本視為已入帳，結帳改名時仍須銜接到正式明細。 */
function isUnbilledHistory(row: EsunCardRow) {
  if (isRealtimeAuthorization(row)) return false;
  const lifecycle = esunRaw(row).acfg;
  return (
    row.status === "pending" ||
    (typeof lifecycle === "string" && lifecycle.trim() === "未入帳")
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
  incomingIds: ReadonlySet<string> = new Set(),
  storedIds: ReadonlySet<string> = new Set(),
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
  // Attach realtime to unbilled rows first so a later billed name cannot leave
  // a second copy visible.
  const unbilledLinks = matchCardAuthorizations(
    realtime.map(candidate),
    history
      .filter((row) => isUnbilledHistory(row) && !targeted.has(row.id))
      .map(candidate),
  );
  const usedRealtime = new Set(unbilledLinks.map((link) => link.id));
  const realtimeLinks = [
    ...unbilledLinks,
    ...matchCardAuthorizations(
      realtime.filter((row) => !usedRealtime.has(row.id)).map(candidate),
      history
        .filter((row) => !isUnbilledHistory(row) && !targeted.has(row.id))
        .map(candidate),
    ),
  ];
  const byTarget = new Map(realtimeLinks.map((link) => [link.posted, link]));
  const unbilled = history.filter(isUnbilledHistory).map((row) => ({
    ...row,
    authorized_at: byTarget.get(row.id)?.authorizedAt ?? row.authorized_at,
  }));
  const newTargets = new Set(realtimeLinks.map((link) => link.posted));
  const openUnbilled = unbilled.filter((row) => !row.matched_transaction_id);
  const openBilled = history.filter(
    (row) =>
      !isUnbilledHistory(row) &&
      !targeted.has(row.id) &&
      !newTargets.has(row.id),
  );
  // 曾同時存在的是不同消費：未結帳列離開明細後，只銜接本次才出現的正式明細。
  const renamedLinks = matchCardAuthorizations(
    openUnbilled
      .filter((row) => row.status === "posted" && !incomingIds.has(row.id))
      .map(candidate),
    openBilled.filter((row) => !storedIds.has(row.id)).map(candidate),
  );
  const renamedTargets = new Set(renamedLinks.map((link) => link.posted));
  // 舊版以 pending 保存的未結帳列沿用原本的配對範圍。
  const historyLinks = [
    ...renamedLinks,
    ...matchCardAuthorizations(
      openUnbilled.filter((row) => row.status === "pending").map(candidate),
      openBilled.filter((row) => !renamedTargets.has(row.id)).map(candidate),
    ),
  ];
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
    ...unbilled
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
  const storedById = new Map(stored.map((row) => [row.id, row]));
  const isCardRecord = (record: SyncWriteRecord) =>
    record.entityType === "bank_transaction" &&
    record.payload.connector_id === "esun" &&
    String(record.payload.source_id).includes(":credit:esun:");
  const incomingIds = new Set(
    alignedRecords.filter(isCardRecord).map((record) => record.recordKey),
  );
  // 已銜接或已結帳的明細不得被晚到的未結帳資料覆寫。
  const currentRecords = alignedRecords.filter((record) => {
    const previous = storedById.get(record.recordKey);
    if (
      !previous ||
      !isCardRecord(record) ||
      !isUnbilledHistory(record.payload as EsunCardRow)
    )
      return true;
    return (
      !previous.matched_transaction_id &&
      (isRealtimeAuthorization(previous) || isUnbilledHistory(previous))
    );
  });
  const preparedRecords = reuseMatchedCardTargets(stored, currentRecords);
  const incoming = preparedRecords.filter(isCardRecord);
  const rows = mergeCardTransactionRows(stored, incoming);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const links = matchEsunAuthorizations(
    rows,
    incomingIds,
    new Set(storedById.keys()),
  );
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
      // 改名後的未結帳列轉回 pending，才能沿用共用配對隱藏舊列並移轉設定。
      ...(historyLinks.length
        ? [
            db
              .prepare(
                `UPDATE bank_transactions SET status = 'pending'
                WHERE connector_id = 'esun' AND status = 'posted'
                  AND matched_transaction_id IS NULL
                  AND id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`,
              )
              .bind(JSON.stringify(historyLinks)),
          ]
        : []),
      ...cardAuthorizationLinkStatements(db, "esun", historyLinks),
    ],
  };
}
