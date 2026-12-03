import type { ConnectorId } from "@taiwan-fin-hub/shared";
import { matchCardAuthorizations } from "./card-authorization-matching";
import {
  mergeCardTransactionRows,
  type CardTransactionRow,
} from "./card-authorization-write";
import type { SyncWriteRecord } from "./persistence";
import { PREFERENCE_COPY_ON_CONFLICT } from "./transaction-merge";

function parseRawObject(rawPayload: string | null | undefined) {
  try {
    const parsed = JSON.parse(rawPayload || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isUnbilledCardRow(
  row: Pick<
    CardTransactionRow,
    "status" | "raw_payload" | "matched_transaction_id"
  >,
) {
  // 升級前寫入 D1 的舊未出帳列仍為 status = 'pending'，一併視為未出帳以平滑收斂。
  if (row.status === "pending" && !row.matched_transaction_id) return true;
  return parseRawObject(row.raw_payload).unbilled === true;
}

function readUnbilledSourceIds(rawPayload: string | null | undefined) {
  const raw = parseRawObject(rawPayload).unbilledSourceIds;
  return Array.isArray(raw)
    ? raw.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      )
    : [];
}

function withUnbilledSourceIds(
  rawPayload: string | null | undefined,
  extraSourceIds: readonly string[],
) {
  const raw = parseRawObject(rawPayload);
  const existing = readUnbilledSourceIds(rawPayload);
  const merged = [...new Set([...existing, ...extraSourceIds])];
  if (merged.length === 0) return rawPayload || "{}";
  return JSON.stringify({ ...raw, unbilledSourceIds: merged });
}

type UnbilledMerge = {
  oldId: string;
  newId: string;
  newRawPayload: string;
};

/**
 * 將已存在 D1 的未出帳列原子合併進對應的已出帳帳單列：移轉計算偏好、備註、分類覆寫、
 * 發票連結與關聯交易引用，記錄原未出帳 source_id 後刪除舊列。
 * 兩端皆已連結發票時略過該對合併，保留雙方紀錄以避免遺失使用者決定或觸發 FK 衝突。
 */
function mergeUnbilledCardStatements(
  db: D1Database,
  connectorId: ConnectorId,
  merges: readonly UnbilledMerge[],
  encryptedConfig?: string,
): D1PreparedStatement[] {
  if (merges.length === 0) return [];
  const json = JSON.stringify(merges);
  const guard =
    encryptedConfig == null
      ? ""
      : " AND EXISTS (SELECT 1 FROM connector_settings WHERE connector_id = ? AND encrypted_config = ?)";
  const bind = (sql: string) =>
    db
      .prepare(sql.replace("/* settings guard */", guard))
      .bind(
        json,
        connectorId,
        ...(encryptedConfig == null ? [] : [connectorId, encryptedConfig]),
      );
  const cte = `WITH requested AS (
      SELECT
        json_extract(value, '$.oldId') AS old_id,
        json_extract(value, '$.newId') AS new_id,
        json_extract(value, '$.newRawPayload') AS new_raw_payload
      FROM json_each(?)
    ), merges AS (
      SELECT r.old_id, r.new_id, r.new_raw_payload
      FROM requested r
      JOIN bank_transactions old_tx ON old_tx.id = r.old_id AND old_tx.connector_id = ?
      JOIN bank_transactions new_tx ON new_tx.id = r.new_id AND new_tx.connector_id = old_tx.connector_id
      LEFT JOIN invoice_transaction_preferences old_invoice
        ON old_invoice.transaction_id = r.old_id AND old_invoice.decision = 'linked'
      LEFT JOIN invoice_transaction_preferences new_invoice
        ON new_invoice.transaction_id = r.new_id AND new_invoice.decision = 'linked'
      WHERE r.old_id <> r.new_id
        AND (old_invoice.invoice_id IS NULL OR new_invoice.invoice_id IS NULL)
        /* settings guard */
    )`;
  return [
    bind(`${cte}
      INSERT INTO bank_transaction_preferences
        (transaction_id, excluded_from_calculation, note, created_at, updated_at)
      SELECT m.new_id, p.excluded_from_calculation, p.note, p.created_at, p.updated_at
      FROM merges m JOIN bank_transaction_preferences p ON p.transaction_id = m.old_id
      WHERE true ${PREFERENCE_COPY_ON_CONFLICT}`),
    bind(`${cte}
      INSERT INTO classification_overrides
        (id, target_type, target_id, category_id, created_at, updated_at)
      SELECT 'override:bank_transaction:' || m.new_id, 'bank_transaction', m.new_id,
        p.category_id, p.created_at, p.updated_at
      FROM merges m JOIN classification_overrides p
        ON p.target_type = 'bank_transaction' AND p.target_id = m.old_id
      WHERE true ON CONFLICT(target_type, target_id) DO NOTHING`),
    bind(`${cte}
      UPDATE invoice_transaction_preferences
      SET transaction_id = (SELECT m.new_id FROM merges m WHERE m.old_id = invoice_transaction_preferences.transaction_id)
      WHERE transaction_id IN (SELECT old_id FROM merges)`),
    bind(`${cte}
      UPDATE bank_transactions SET
        transfer_peer_id = COALESCE((SELECT m.new_id FROM merges m WHERE m.old_id = transfer_peer_id), transfer_peer_id),
        matched_transaction_id = COALESCE((SELECT m.new_id FROM merges m WHERE m.old_id = matched_transaction_id), matched_transaction_id)
      WHERE transfer_peer_id IN (SELECT old_id FROM merges)
        OR matched_transaction_id IN (SELECT old_id FROM merges)`),
    bind(`${cte}
      UPDATE bank_transactions
      SET raw_payload = (SELECT m.new_raw_payload FROM merges m WHERE m.new_id = bank_transactions.id)
      WHERE id IN (SELECT new_id FROM merges)`),
    bind(`${cte}
      DELETE FROM bank_transaction_preferences
      WHERE transaction_id IN (SELECT old_id FROM merges)`),
    bind(`${cte}
      DELETE FROM classification_overrides
      WHERE target_type = 'bank_transaction' AND target_id IN (SELECT old_id FROM merges)`),
    bind(`${cte}
      DELETE FROM bank_transactions
      WHERE id IN (SELECT old_id FROM merges)`),
  ];
}

/**
 * 銜接「未出帳已請款明細（posted + raw.unbilled）」與「已出帳帳單明細（posted）」，
 * 同時平滑收斂舊版本寫入 D1 的 pending 未出帳列。
 * 兩者均為銀行已請款消費，不需跨日配對，以同帳戶、同卡、同消費日、同幣別同金額一對一合併，
 * 並在帳單列 `raw.unbilledSourceIds` 記住已合併的原未出帳識別，避免重送復活或誤吞同日新消費。
 */
export async function prepareUnbilledCardWrite(
  db: D1Database,
  connectorId: ConnectorId,
  records: SyncWriteRecord[],
  options: {
    sourcePattern: string;
    cardId: (row: CardTransactionRow) => string | undefined;
    encryptedConfig?: string;
  },
) {
  const stored = (
    await db
      .prepare(
        "SELECT * FROM bank_transactions WHERE connector_id = ? AND source_id LIKE ?",
      )
      .bind(connectorId, options.sourcePattern)
      .all<CardTransactionRow>()
  ).results;
  const storedById = new Map(stored.map((row) => [row.id, row]));

  // 追蹤舊版曾以 matched_transaction_id 隱藏的 pending 列最終目標，避免重送時復活。
  const legacyTargetById = new Map<string, CardTransactionRow>();
  const legacyMatchedTargets = new Set<string>();
  for (const row of stored) {
    if (!row.matched_transaction_id) continue;
    let target = storedById.get(row.matched_transaction_id);
    const visited = new Set<string>([row.id]);
    while (target?.matched_transaction_id && !visited.has(target.id)) {
      visited.add(target.id);
      target = storedById.get(target.matched_transaction_id);
    }
    if (target) {
      legacyTargetById.set(row.id, target);
      legacyMatchedTargets.add(target.id);
    }
  }

  // 追蹤已合併至帳單列的未出帳 source_id，避免晚到重送復活或重新佔用其他同額帳單。
  const mergedTargetBySourceId = new Map<string, CardTransactionRow>();
  const billedWithMergedSources = new Set<string>();
  for (const row of stored) {
    if (row.status !== "posted" || isUnbilledCardRow(row)) continue;
    const mergedIds = readUnbilledSourceIds(row.raw_payload);
    if (mergedIds.length === 0) continue;
    billedWithMergedSources.add(row.id);
    for (const sourceId of mergedIds) {
      mergedTargetBySourceId.set(sourceId, row);
    }
  }

  const preparedMap = new Map<string, SyncWriteRecord>();
  for (const record of records) {
    if (
      record.entityType !== "bank_transaction" ||
      record.payload.connector_id !== connectorId
    ) {
      preparedMap.set(`${record.entityType}:${record.recordKey}`, record);
      continue;
    }
    const row = record.payload as CardTransactionRow;
    const unbilled = isUnbilledCardRow(row);
    const legacyTarget = legacyTargetById.get(row.id);
    if (legacyTarget) {
      if (unbilled) continue;
      const rewritten: SyncWriteRecord = {
        ...record,
        recordKey: legacyTarget.id,
        payload: {
          ...record.payload,
          id: legacyTarget.id,
          source_id: legacyTarget.source_id,
          account_id: legacyTarget.account_id,
          raw_payload: withUnbilledSourceIds(
            String(record.payload.raw_payload ?? "{}"),
            readUnbilledSourceIds(legacyTarget.raw_payload),
          ),
        },
      };
      preparedMap.set(`bank_transaction:${rewritten.recordKey}`, rewritten);
      continue;
    }

    const mergedTarget = mergedTargetBySourceId.get(row.source_id);
    if (mergedTarget && mergedTarget.id !== row.id) {
      if (unbilled) continue;
      const rewritten: SyncWriteRecord = {
        ...record,
        recordKey: mergedTarget.id,
        payload: {
          ...record.payload,
          id: mergedTarget.id,
          source_id: mergedTarget.source_id,
          account_id: mergedTarget.account_id,
          raw_payload: withUnbilledSourceIds(
            String(record.payload.raw_payload ?? "{}"),
            readUnbilledSourceIds(mergedTarget.raw_payload),
          ),
        },
      };
      preparedMap.set(`bank_transaction:${rewritten.recordKey}`, rewritten);
      continue;
    }

    const existing = storedById.get(row.id);
    if (
      existing &&
      existing.status === "posted" &&
      !isUnbilledCardRow(existing) &&
      unbilled
    ) {
      // 同 ID 已轉為帳單列，不再被晚到的未出帳列降級覆寫。
      continue;
    }

    const preserved =
      existing && !unbilled
        ? {
            ...record,
            payload: {
              ...record.payload,
              raw_payload: withUnbilledSourceIds(
                String(record.payload.raw_payload ?? "{}"),
                readUnbilledSourceIds(existing.raw_payload),
              ),
            },
          }
        : record;
    const key = `bank_transaction:${preserved.recordKey}`;
    const alreadyPrepared = preparedMap.get(key);
    if (
      alreadyPrepared &&
      !isUnbilledCardRow(alreadyPrepared.payload as CardTransactionRow) &&
      unbilled
    ) {
      continue;
    }
    preparedMap.set(key, preserved);
  }

  const preparedRecords = [...preparedMap.values()];
  const incomingCardRecords = preparedRecords.filter(
    (record) =>
      record.entityType === "bank_transaction" &&
      record.payload.connector_id === connectorId &&
      Boolean(options.cardId(record.payload as CardTransactionRow)),
  );
  const rows = mergeCardTransactionRows(stored, incomingCardRecords);
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const candidate = (row: CardTransactionRow) => ({
    id: row.id,
    sourceId: row.source_id,
    accountId: row.account_id,
    cardId: options.cardId(row),
    authorizedAt: row.authorized_at,
    amount: row.amount,
    currency: row.currency,
  });

  const unbilledCandidates = rows
    .filter((row) => isUnbilledCardRow(row) && Boolean(options.cardId(row)))
    .map(candidate);
  const billedCandidates = rows
    .filter(
      (row) =>
        row.status === "posted" &&
        !isUnbilledCardRow(row) &&
        !billedWithMergedSources.has(row.id) &&
        !legacyMatchedTargets.has(row.id) &&
        Boolean(options.cardId(row)),
    )
    .map(candidate);

  const links = matchCardAuthorizations(unbilledCandidates, billedCandidates);
  if (links.length === 0) {
    return { records: preparedRecords, afterPromoteStatements: [] };
  }

  const dropUnbilledIds = new Set<string>();
  const extraSourcesByBilledId = new Map<string, string[]>();
  const dbMerges: UnbilledMerge[] = [];

  for (const link of links) {
    const oldRow = rowById.get(link.id);
    const newRow = rowById.get(link.posted);
    if (!oldRow || !newRow || oldRow.id === newRow.id) continue;
    dropUnbilledIds.add(oldRow.id);
    if (storedById.has(oldRow.id)) {
      dbMerges.push({
        oldId: oldRow.id,
        newId: newRow.id,
        newRawPayload: withUnbilledSourceIds(newRow.raw_payload, [
          oldRow.source_id,
        ]),
      });
    } else {
      // 未出帳列是本次同批才出現的重複列，直接濾除並把原 source_id 寫入帳單列即可。
      const list = extraSourcesByBilledId.get(newRow.id) ?? [];
      list.push(oldRow.source_id);
      extraSourcesByBilledId.set(newRow.id, list);
    }
  }

  const finalRecords: SyncWriteRecord[] = [];
  const rawUpdatesForExistingBilled: Array<{
    id: string;
    rawPayload: string;
  }> = [];

  for (const record of preparedRecords) {
    if (
      record.entityType === "bank_transaction" &&
      dropUnbilledIds.has(record.recordKey)
    ) {
      continue;
    }
    const extraSources =
      record.entityType === "bank_transaction"
        ? extraSourcesByBilledId.get(record.recordKey)
        : undefined;
    if (extraSources) {
      extraSourcesByBilledId.delete(record.recordKey);
      finalRecords.push({
        ...record,
        payload: {
          ...record.payload,
          raw_payload: withUnbilledSourceIds(
            String(record.payload.raw_payload ?? "{}"),
            extraSources,
          ),
        },
      });
      continue;
    }
    finalRecords.push(record);
  }

  // 若目標帳單列原本就在 D1 且本次未重送，但配掉了本次新來的未出帳列，補更新其 unbilledSourceIds。
  for (const [billedId, extraSources] of extraSourcesByBilledId) {
    const existing = storedById.get(billedId);
    if (!existing) continue;
    rawUpdatesForExistingBilled.push({
      id: billedId,
      rawPayload: withUnbilledSourceIds(existing.raw_payload, extraSources),
    });
  }

  const guard =
    options.encryptedConfig == null
      ? ""
      : " AND EXISTS (SELECT 1 FROM connector_settings WHERE connector_id = ? AND encrypted_config = ?)";
  const afterPromoteStatements: D1PreparedStatement[] = [
    ...mergeUnbilledCardStatements(
      db,
      connectorId,
      dbMerges,
      options.encryptedConfig,
    ),
    ...rawUpdatesForExistingBilled.map(({ id, rawPayload }) =>
      db
        .prepare(
          `UPDATE bank_transactions SET raw_payload = ? WHERE id = ? AND connector_id = ?${guard}`,
        )
        .bind(
          rawPayload,
          id,
          connectorId,
          ...(options.encryptedConfig == null
            ? []
            : [connectorId, options.encryptedConfig]),
        ),
    ),
  ];

  return {
    records: finalRecords,
    afterPromoteStatements,
  };
}
