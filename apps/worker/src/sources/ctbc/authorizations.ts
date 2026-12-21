import {
  ctbcTransactionsMatch,
  normalizeMerchantName,
  purchaseDay,
} from "./protocol";
import {
  matchCardAuthorizations,
  matchCrossDayCardAuthorizations,
} from "../../features/sync/card-authorization-matching";
import { cardTransactionPreferenceStatements } from "../../features/sync/card-authorization-write";
import { mergeLegacyTransactionStatements } from "../../features/sync/transaction-merge";
import type { SyncWriteRecord } from "../../features/sync/persistence";

type Row = Record<string, unknown> & {
  id: string;
  source_id: string;
  account_id: string;
  status: string;
  authorized_at: string | null;
  posted_date: string | null;
  amount: number;
  currency: string;
  description: string;
  raw_payload: string;
  matched_transaction_id?: string | null;
};
const raw = (row: Row): Record<string, unknown> =>
  JSON.parse(row.raw_payload || "{}");
const candidate = (row: Row) => ({
  authorizedAt: row.authorized_at ?? undefined,
  postedDate: row.posted_date ?? undefined,
  amount: row.amount,
  currency: row.currency,
  description: row.description,
  raw: raw(row),
});

// Older promotions retained the authorization ID and stored the old statement
// identity only in syncSourceId. The newer statement carries it as legacySourceId.
function legacyStatementPairs(rows: Iterable<Row>) {
  const promotions = new Map<string, Row[]>();
  const statements = new Map<string, Row[]>();
  for (const row of rows) {
    if (
      row.status !== "posted" ||
      row.matched_transaction_id ||
      !row.authorized_at ||
      !row.posted_date ||
      !row.description
    )
      continue;
    const data = raw(row);
    if (typeof data.cardLast4 !== "string" || !/^\d{4}$/.test(data.cardLast4))
      continue;
    const promoted = data.authorizationMatched === true;
    if (promoted && data.authorizationHash) continue;
    const identity = promoted ? data.syncSourceId : data.legacySourceId;
    if (typeof identity !== "string" || !identity.startsWith("ctbc:card:tx:"))
      continue;
    const key = JSON.stringify([
      identity,
      row.account_id,
      data.cardLast4,
      row.currency,
      row.amount,
      row.description,
      purchaseDay(row.authorized_at),
      row.posted_date,
    ]);
    const group = promoted ? promotions : statements;
    group.set(key, [...(group.get(key) ?? []), row]);
  }
  return [...promotions].flatMap(([key, originals]) => {
    const copies = statements.get(key);
    return originals.length === 1 && copies?.length === 1
      ? [{ original: originals[0]!, statement: copies[0]! }]
      : [];
  });
}

export async function prepareCtbcAuthorizationWrite(
  db: D1Database,
  records: SyncWriteRecord[],
) {
  const stored = (
    await db
      .prepare(
        "SELECT * FROM bank_transactions WHERE connector_id = 'ctbc' AND source_id LIKE 'ctbc:card:tx:%'",
      )
      .all<Row>()
  ).results;
  const current = records.filter(
    (r) =>
      r.entityType === "bank_transaction" &&
      String(r.payload.source_id).startsWith("ctbc:card:tx:"),
  );
  const incomingPosted = current.filter((r) => r.payload.status === "posted");
  const rewritten = new Map<string, SyncWriteRecord>();
  const claimed = new Set<string>();
  for (const record of current) {
    const row = record.payload as Row;
    const metadata = raw(row);
    let existing =
      stored.find((s) => s.id === row.id) ??
      stored.find(
        (s) =>
          s.account_id === row.account_id &&
          raw(s).syncSourceId === row.source_id,
      );
    if (row.status === "posted" && existing?.matched_transaction_id) {
      existing = stored.find((s) => s.id === existing!.matched_transaction_id);
    }
    if (
      (!existing || existing.status === "pending") &&
      row.status === "posted" &&
      metadata.legacySourceId
    ) {
      const legacy = stored.find(
        (s) =>
          s.source_id === metadata.legacySourceId &&
          s.status === "posted" &&
          !s.authorized_at &&
          !s.posted_date,
      );
      if (legacy) {
        // A date-less legacy identity is only repairable when the current feed
        // supplies exactly one replacement. Never guess among recurring charges.
        const replacements = incomingPosted.filter(
          (r) =>
            raw(r.payload as Row).legacySourceId === metadata.legacySourceId,
        );
        if (
          replacements.length !== 1 ||
          legacy.amount !== row.amount ||
          legacy.currency !== row.currency ||
          legacy.description !== row.description ||
          raw(legacy).cardLast4 !== metadata.cardLast4
        ) {
          throw new Error(
            "中信舊已入帳明細無法唯一對應，保留原資料，未寫入本次同步。",
          );
        }
        existing = legacy;
      }
    }
    if (!existing && row.status === "posted") {
      const matches = stored.filter(
        (s) =>
          s.status === "posted" &&
          s.account_id === row.account_id &&
          ctbcTransactionsMatch(candidate(s), candidate(row)),
      );
      if (
        matches.length === 1 &&
        incomingPosted.filter((r) =>
          ctbcTransactionsMatch(
            candidate(r.payload as Row),
            candidate(matches[0]!),
          ),
        ).length === 1
      )
        existing = matches[0];
    }
    // A late authorization response must never downgrade a posted transaction.
    if (existing?.status === "posted" && row.status === "pending") continue;
    if (existing && claimed.has(existing.id))
      throw new Error("中信交易識別重複，未寫入本次同步。");
    if (existing) claimed.add(existing.id);
    const updated: Row = {
      ...row,
      ...(existing
        ? {
            id: existing.id,
            source_id: existing.source_id,
            account_id: existing.account_id,
          }
        : {}),
      authorized_at: existing?.authorized_at?.includes("T")
        ? existing.authorized_at
        : row.authorized_at,
      raw_payload: JSON.stringify({
        ...metadata,
        syncSourceId: row.source_id,
        ...(existing &&
        (raw(existing).authorizationMatched ||
          (existing.status === "pending" &&
            row.status === "posted" &&
            existing.source_id === row.source_id))
          ? { authorizationMatched: true }
          : {}),
      }),
    };
    rewritten.set(record.recordKey, {
      ...record,
      recordKey: updated.id,
      payload: updated,
    });
  }
  const all = new Map(stored.map((s) => [s.id, s]));
  for (const record of rewritten.values()) {
    const row = record.payload as Row;
    all.set(row.id, {
      ...row,
      matched_transaction_id: all.get(row.id)?.matched_transaction_id,
    });
  }
  const savedLinks = stored.filter(
    (s) => s.status === "pending" && s.matched_transaction_id,
  );
  const usedPosted = new Set(savedLinks.map((s) => s.matched_transaction_id));
  const storedIds = new Set(stored.map((row) => row.id));
  const repairs: { old_id: string; new_id: string }[] = [];
  const reserved = new Set<string>();
  for (const { original, statement } of legacyStatementPairs(all.values())) {
    if (
      !storedIds.has(original.id) ||
      claimed.has(original.id) ||
      usedPosted.has(original.id) ||
      usedPosted.has(statement.id)
    )
      continue;
    reserved.add(original.id);
    reserved.add(statement.id);
    if (storedIds.has(statement.id)) {
      repairs.push({ old_id: statement.id, new_id: original.id });
      continue;
    }
    // Reuse the authorization ID before staging so this is not counted as new.
    const record = rewritten.get(statement.id)!;
    rewritten.set(statement.id, {
      ...record,
      recordKey: original.id,
      payload: {
        ...record.payload,
        id: original.id,
        source_id: original.source_id,
        authorized_at: original.authorized_at,
        raw_payload: JSON.stringify({
          ...raw(statement),
          authorizationMatched: true,
        }),
      },
    });
  }
  // The connector can promote an authorization before this persistence pass.
  // CTBC posted feeds contain dates only; a retained time identifies an
  // authorization even in duplicates left by earlier syncs.
  const authorizationIds = new Set(
    [...all.values()]
      .filter(
        (s) =>
          s.status === "pending" ||
          (!raw(s).authorizationMatched &&
            (/T\d{2}:\d{2}/.test(s.authorized_at ?? "") ||
              stored.some(
                (previous) =>
                  previous.id === s.id && previous.status === "pending",
              ))),
      )
      .map((s) => s.id),
  );
  const pending = [...all.values()].filter(
    (s) =>
      authorizationIds.has(s.id) &&
      !reserved.has(s.id) &&
      !s.matched_transaction_id &&
      !usedPosted.has(s.id),
  );
  const posted = [...all.values()].filter(
    (s) =>
      s.status === "posted" &&
      !reserved.has(s.id) &&
      !usedPosted.has(s.id) &&
      !authorizationIds.has(s.id),
  );
  const matchCandidate = (row: Row) => {
    const metadata = raw(row);
    return {
      id: row.id,
      sourceId: row.source_id,
      accountId: row.account_id,
      cardId:
        typeof metadata.cardLast4 === "string" &&
        /^\d{4}$/.test(metadata.cardLast4)
          ? metadata.cardLast4
          : undefined,
      authorizedAt: row.authorized_at,
      amount: row.amount,
      currency: row.currency,
      authorizationId:
        typeof metadata.authorizationHash === "string"
          ? metadata.authorizationHash
          : undefined,
      row,
    };
  };
  const authorizationCandidates = pending.map(matchCandidate);
  const detailCandidates = posted.map(matchCandidate);
  const sameDayLinks = matchCardAuthorizations(
    authorizationCandidates,
    detailCandidates,
    {
      matchesReference: (left, right) =>
        left.accountId === right.accountId &&
        (!left.cardId || !right.cardId || left.cardId === right.cardId) &&
        ctbcTransactionsMatch(candidate(left.row), candidate(right.row)),
    },
  );
  const crossDayLinks = matchCrossDayCardAuthorizations(
    authorizationCandidates,
    detailCandidates,
    sameDayLinks,
  );
  // The merged row keeps the authorization ID; a cross-day pair takes the
  // detail's purchase day so later feeds still identify it by that day.
  const crossDayIds = new Set(crossDayLinks.map((link) => link.id));
  const newLinks = [...sameDayLinks, ...crossDayLinks].map((link) => ({
    ...all.get(link.id)!,
    matched_transaction_id: link.posted,
  }));
  // Payments, fees and other rows without an authorization code get one
  // identity in the unbilled feed and another in the statement feed. Once the
  // statement closes, the unbilled row is no longer returned; keep it (ID and
  // user settings) and fold the statement row into it. This also repairs
  // duplicates left by earlier syncs.
  const returnedIds = new Set(
    [...rewritten.values()].map((record) => (record.payload as Row).id),
  );
  const linkedIds = new Set(
    [...savedLinks, ...newLinks].flatMap((s) => [
      s.id,
      s.matched_transaction_id,
    ]),
  );
  const withoutAuthorization = (s: Row) =>
    s.status === "posted" &&
    !raw(s).authorizationHash &&
    !authorizationIds.has(s.id) &&
    !reserved.has(s.id) &&
    !linkedIds.has(s.id);
  const lifecycleKey = (s: Row) =>
    JSON.stringify([
      s.account_id,
      s.currency,
      s.amount,
      normalizeMerchantName(s.description ?? ""),
    ]);
  const groupByKey = (rows: Row[]) => {
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const key = lifecycleKey(row);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return groups;
  };
  // Either feed may omit the purchase date; the posting date then decides.
  const sameTransaction = (left: Row, right: Row) => {
    const a = raw(left).cardLast4;
    const b = raw(right).cardLast4;
    if (a && b && a !== b) return false;
    return left.authorized_at && right.authorized_at
      ? purchaseDay(left.authorized_at) === purchaseDay(right.authorized_at)
      : !!left.posted_date && left.posted_date === right.posted_date;
  };
  const returned = groupByKey(
    [...all.values()].filter(
      (s) => returnedIds.has(s.id) && withoutAuthorization(s),
    ),
  );
  const feedChangeLinks = [
    ...groupByKey(
      stored.filter((s) => !returnedIds.has(s.id) && withoutAuthorization(s)),
    ),
  ].flatMap(([key, unreturned]) => {
    const links: Row[] = [];
    let left = unreturned;
    let right = returned.get(key) ?? [];
    const link = (s: Row, target: Row) => {
      links.push({ ...s, matched_transaction_id: target.id });
      left = left.filter((row) => row !== s);
      right = right.filter((row) => row !== target);
    };
    // Never guess: pair rows that are each other's only counterpart, then
    // interchangeable rows only when both sides have the same number.
    for (let progress = true; progress;) {
      progress = false;
      for (const s of left) {
        const targets = right.filter((row) => sameTransaction(s, row));
        if (
          targets.length === 1 &&
          left.filter((row) => sameTransaction(row, targets[0]!)).length === 1
        ) {
          link(s, targets[0]!);
          progress = true;
        }
      }
    }
    for (const s of left) {
      const targets = right.filter((row) => sameTransaction(s, row));
      const sources = left.filter((row) =>
        targets.some((target) => sameTransaction(row, target)),
      );
      if (
        targets.length &&
        targets.length === sources.length &&
        sources.every(
          (row) =>
            right.filter((target) => sameTransaction(row, target)).length ===
              targets.length &&
            targets.every((target) => sameTransaction(row, target)),
        )
      )
        sources.forEach((row, index) => link(row, targets[index]!));
    }
    return links;
  });
  // CTBC retains the authorization ID and removes the formal duplicate. Two
  // existing linked invoices cannot be merged without discarding a decision.
  const invoices = new Set(
    (
      await db
        .prepare(
          `SELECT transaction_id FROM invoice_transaction_preferences
    WHERE decision = 'linked' AND transaction_id IN (SELECT id FROM bank_transactions WHERE connector_id = 'ctbc')`,
        )
        .all<{ transaction_id: string }>()
    ).results.map((row) => row.transaction_id),
  );
  const links = [...savedLinks, ...newLinks, ...feedChangeLinks].flatMap(
    (pendingRow) => {
      const posted = all.get(pendingRow.matched_transaction_id ?? "");
      return posted &&
        posted.id !== pendingRow.id &&
        !(invoices.has(posted.id) && invoices.has(pendingRow.id))
        ? [
            {
              id: pendingRow.id,
              posted: posted.id,
              postedName: posted.description,
              postedDate: posted.posted_date,
              postedAmount: posted.amount,
              postedSourceId: posted.source_id,
              postedCardLast4: posted.card_last4 ?? null,
              postedCardName: posted.card_name ?? null,
              postedAuthorizedAt: crossDayIds.has(pendingRow.id)
                ? posted.authorized_at
                : null,
            },
          ]
        : [];
    },
  );
  const linksJson = JSON.stringify(links);
  return {
    records: records.flatMap((r) =>
      current.includes(r)
        ? rewritten.has(r.recordKey)
          ? [rewritten.get(r.recordKey)!]
          : []
        : [r],
    ),
    afterPromoteStatements: [
      ...(repairs.length
        ? mergeLegacyTransactionStatements(
            db,
            {
              candidates: `SELECT value ->> '$.old_id' AS old_id, value ->> '$.new_id' AS new_id FROM json_each(?)`,
              updateTarget: `UPDATE bank_transactions AS original SET
                card_last4 = COALESCE(original.card_last4, statement.card_last4),
                card_name = COALESCE(original.card_name, statement.card_name),
                raw_payload = json_set(statement.raw_payload, '$.authorizationMatched', json('true'), '$.syncSourceId', statement.source_id)
              FROM merges m JOIN bank_transactions statement ON statement.id = m.old_id
              WHERE original.id = m.new_id`,
            },
            JSON.stringify(repairs),
          )
        : []),
      db
        .prepare(
          `UPDATE bank_transactions SET
          status = 'posted',
          description = COALESCE(NULLIF(trim(json_extract(link.value, '$.postedName')), ''), description),
          counterparty = COALESCE(NULLIF(trim(json_extract(link.value, '$.postedName')), ''), counterparty),
          posted_date = COALESCE(json_extract(link.value, '$.postedDate'), posted_date),
          authorized_at = COALESCE(json_extract(link.value, '$.postedAuthorizedAt'), authorized_at),
          amount = COALESCE(json_extract(link.value, '$.postedAmount'), amount),
          -- Matching requires equal suffixes when both exist; only fill gaps such
          -- as authorizations stored before card columns existed.
          card_last4 = COALESCE(card_last4, json_extract(link.value, '$.postedCardLast4')),
          card_name = COALESCE(card_name, json_extract(link.value, '$.postedCardName')),
          raw_payload = json_set(raw_payload, '$.authorizationMatched', json('true'), '$.syncSourceId', json_extract(link.value, '$.postedSourceId')),
          matched_transaction_id = NULL
        FROM json_each(?) link
        WHERE connector_id = 'ctbc' AND bank_transactions.id = json_extract(link.value, '$.id')`,
        )
        .bind(linksJson),
      db
        .prepare(
          `UPDATE manual_recurring_expenses SET transaction_id = link.value ->> '$.id'
        FROM json_each(?) link WHERE transaction_id = link.value ->> '$.posted'`,
        )
        .bind(linksJson),
      ...cardTransactionPreferenceStatements(
        db,
        links.map((link) => ({ id: link.posted, posted: link.id })),
        {
          connectorId: "ctbc",
          fillUncategorized: true,
        },
      ),
      db
        .prepare(
          `UPDATE bank_transactions SET matched_transaction_id = NULL
        WHERE matched_transaction_id IN (SELECT json_extract(value, '$.posted') FROM json_each(?))`,
        )
        .bind(linksJson),
      db
        .prepare(
          `DELETE FROM invoice_transaction_preferences
        WHERE transaction_id IN (SELECT json_extract(value, '$.posted') FROM json_each(?))
          AND decision <> 'linked'`,
        )
        .bind(linksJson),
      db
        .prepare(
          `DELETE FROM classification_overrides
        WHERE target_type = 'bank_transaction'
          AND target_id IN (SELECT json_extract(value, '$.posted') FROM json_each(?))`,
        )
        .bind(linksJson),
      db
        .prepare(
          `DELETE FROM bank_transaction_preferences
        WHERE transaction_id IN (SELECT json_extract(value, '$.posted') FROM json_each(?))`,
        )
        .bind(linksJson),
      db
        .prepare(
          `DELETE FROM bank_transactions
        WHERE connector_id = 'ctbc'
          AND id IN (SELECT json_extract(value, '$.posted') FROM json_each(?))
          AND id NOT IN (SELECT json_extract(value, '$.id') FROM json_each(?))`,
        )
        .bind(linksJson, linksJson),
    ],
  };
}
