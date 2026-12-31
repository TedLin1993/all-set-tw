import {
  captureStagedActivityBefore,
  captureStagedActivityAfter,
  removeDuplicateTdccReportActivity,
  stagedReportedDuplicateTdccTradeSql,
} from "./reports/activity-capture";
import {
  createDrizzle,
  sanitizeDatabaseError,
  syncWriteStaging,
} from "../../db";
import { eq, lt } from "drizzle-orm";
import type { ConnectorId, SyncNewRecordCounts } from "@taiwan-fin-hub/shared";
import { reportSyncProgress } from "../../sources/sync-progress";
import { ConnectorSettingsChangedError } from "./errors";

export type SyncEntityType =
  | "invoice"
  | "invoice_line_item"
  | "bank_account"
  | "bank_balance_snapshot"
  | "bank_transaction"
  | "credit_card_bill"
  | "investment_position"
  | "investment_transaction"
  | "net_worth_history";

export type SyncWriteRecord = {
  entityType: SyncEntityType;
  recordKey: string;
  payload: Record<string, unknown>;
};

type SettingsGuard = {
  connectorId: ConnectorId;
  encryptedConfig: string;
};

type EntityConfig = {
  table: string;
  columns: string[];
  conflictColumns: string[];
  updateColumns: string[];
};

const ENTITY_ORDER: SyncEntityType[] = [
  "invoice",
  "invoice_line_item",
  "bank_account",
  "bank_balance_snapshot",
  "bank_transaction",
  "credit_card_bill",
  "investment_position",
  "investment_transaction",
  "net_worth_history",
];

const ENTITY_CONFIG: Record<SyncEntityType, EntityConfig> = {
  invoice: {
    table: "invoices",
    columns: [
      "id",
      "connector_id",
      "source_id",
      "invoice_number",
      "invoice_date",
      "seller_name",
      "amount",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "source_id"],
    updateColumns: [
      "invoice_number",
      "invoice_date",
      "seller_name",
      "amount",
      "raw_payload",
      "updated_at",
    ],
  },
  invoice_line_item: {
    table: "invoice_line_items",
    columns: [
      "id",
      "invoice_id",
      "connector_id",
      "invoice_source_id",
      "source_id",
      "line_number",
      "description",
      "quantity",
      "unit_price",
      "amount",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "invoice_source_id", "source_id"],
    updateColumns: [
      "invoice_id",
      "line_number",
      "description",
      "quantity",
      "unit_price",
      "amount",
      "raw_payload",
      "updated_at",
    ],
  },
  bank_account: {
    table: "bank_accounts",
    columns: [
      "id",
      "connector_id",
      "source_id",
      "institution_name",
      "account_name",
      "account_type",
      "loan_category",
      "loan_interest_rate",
      "currency",
      "credit_limit",
      "opened_date",
      "maturity_date",
      "inactive_at",
      "bank_code",
      "account_last4",
      "autopay_status",
      "autopay_bank_code",
      "autopay_account_last4",
      "autopay_account_source_id",
      "transactions_unavailable_reason",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "source_id"],
    updateColumns: [
      "institution_name",
      "account_name",
      "account_type",
      "loan_category",
      "loan_interest_rate",
      "currency",
      "credit_limit",
      "opened_date",
      "maturity_date",
      "inactive_at",
      "bank_code",
      "account_last4",
      "autopay_status",
      "autopay_bank_code",
      "autopay_account_last4",
      "autopay_account_source_id",
      // 每次同步依本次結果覆寫，權限恢復後自動清除。
      "transactions_unavailable_reason",
      "raw_payload",
      "updated_at",
    ],
  },
  bank_balance_snapshot: {
    table: "bank_balance_snapshots",
    columns: [
      "id",
      "connector_id",
      "account_id",
      "source_id",
      "balance",
      "available_balance",
      "statement_balance",
      "payment_due_date",
      "statement_closing_date",
      "loan_payment_amount",
      "loan_payment_status",
      "loan_installments_paid",
      "loan_installments_total",
      "no_payment_needed",
      "currency",
      "as_of_at",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "account_id", "source_id"],
    updateColumns: [
      "balance",
      "available_balance",
      "statement_balance",
      "payment_due_date",
      "statement_closing_date",
      "loan_payment_amount",
      "loan_payment_status",
      "loan_installments_paid",
      "loan_installments_total",
      "no_payment_needed",
      "currency",
      "as_of_at",
      "raw_payload",
      "updated_at",
    ],
  },
  bank_transaction: {
    table: "bank_transactions",
    columns: [
      "id",
      "connector_id",
      "account_id",
      "source_id",
      "posted_date",
      "authorized_at",
      "amount",
      "currency",
      "description",
      "counterparty",
      "status",
      "transfer_peer_id",
      "card_last4",
      "card_name",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "account_id", "source_id"],
    updateColumns: [
      "posted_date",
      "authorized_at",
      "amount",
      "currency",
      "description",
      "counterparty",
      "status",
      "transfer_peer_id",
      "card_last4",
      "card_name",
      "raw_payload",
      "updated_at",
    ],
  },
  credit_card_bill: {
    table: "credit_card_bills",
    columns: [
      "id",
      "connector_id",
      "account_id",
      "source_id",
      "billing_period",
      "statement_amount",
      "minimum_payment",
      "paid_amount",
      "is_paid",
      "payment_due_date",
      "statement_closing_date",
      "currency",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "account_id", "billing_period"],
    updateColumns: [
      "source_id",
      "statement_amount",
      "minimum_payment",
      "paid_amount",
      "is_paid",
      "payment_due_date",
      "statement_closing_date",
      "currency",
      "raw_payload",
      "updated_at",
    ],
  },
  investment_position: {
    table: "investment_positions",
    columns: [
      "id",
      "connector_id",
      "source_id",
      "asset_type",
      "symbol",
      "name",
      "broker_no",
      "broker_account",
      "market",
      "quantity",
      "market_value",
      "cash_balance",
      "cost_basis",
      "unrealized_pnl",
      "currency",
      "as_of_date",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "source_id", "as_of_date"],
    updateColumns: [
      "asset_type",
      "symbol",
      "name",
      "broker_no",
      "broker_account",
      "market",
      "quantity",
      "market_value",
      "cash_balance",
      "cost_basis",
      "unrealized_pnl",
      "currency",
      "raw_payload",
      "updated_at",
    ],
  },
  investment_transaction: {
    table: "investment_transactions",
    columns: [
      "id",
      "connector_id",
      "account_id",
      "source_id",
      "broker_no",
      "broker_account",
      "broker_name",
      "symbol",
      "name",
      "asset_type",
      "trade_date",
      "posted_date",
      "transaction_code",
      "transaction_name",
      "quantity",
      "price",
      "amount",
      "realized_pnl",
      "currency",
      "raw_payload",
      "created_at",
      "updated_at",
    ],
    conflictColumns: ["connector_id", "account_id", "source_id"],
    updateColumns: [
      "broker_no",
      "broker_account",
      "broker_name",
      "symbol",
      "name",
      "asset_type",
      "trade_date",
      "posted_date",
      "transaction_code",
      "transaction_name",
      "quantity",
      "price",
      "amount",
      "realized_pnl",
      "currency",
      "raw_payload",
      "updated_at",
    ],
  },
  net_worth_history: {
    table: "net_worth_history",
    columns: [
      "id",
      "date",
      "net_worth",
      "asset_type",
      "source",
      "snapshotted_at",
    ],
    conflictColumns: ["source", "asset_type", "date"],
    updateColumns: ["net_worth", "snapshotted_at"],
  },
};

const STAGING_CHUNK_SIZE = 100;
const STAGING_RETENTION_MS = 24 * 60 * 60 * 1_000;

const NEW_RECORD_ENTITIES = {
  invoice: "invoices",
  bank_transaction: "bankTransactions",
  investment_transaction: "investmentTransactions",
} as const satisfies Partial<Record<SyncEntityType, keyof SyncNewRecordCounts>>;

export function emptySyncNewRecordCounts(): SyncNewRecordCounts {
  return { invoices: 0, bankTransactions: 0, investmentTransactions: 0 };
}

/**
 * Append normalized records to a durable staging run without promoting them.
 *
 * Durable Queue based syncs use this between invocations.  The existing
 * `persistStagedSyncWrite` helper below remains the one-shot compatibility
 * path for connectors that still complete in a single invocation.
 */
export async function stageSyncWriteRecords(
  db: D1Database,
  runId: string,
  records: SyncWriteRecord[],
) {
  if (records.length === 0) return;
  const createdAt = new Date().toISOString();
  // 保留 JSON set-based upsert：每 chunk 只綁定三個參數，避免逐筆 values 擴大參數量。
  for (let offset = 0; offset < records.length; offset += STAGING_CHUNK_SIZE) {
    const chunk = records.slice(offset, offset + STAGING_CHUNK_SIZE);
    await db
      .prepare(
        `INSERT INTO sync_write_staging (run_id, entity_type, record_key, payload, created_at)
       SELECT
         ?1,
         json_extract(value, '$.entityType'),
         json_extract(value, '$.recordKey'),
         json_extract(value, '$.payload'),
         ?2
       FROM json_each(?3)
       WHERE 1
       ON CONFLICT(run_id, entity_type, record_key) DO UPDATE SET
         payload = excluded.payload,
         created_at = excluded.created_at`,
      )
      .bind(runId, createdAt, JSON.stringify(chunk))
      .run();
  }
}

/**
 * Atomically replace staged records for the specified entity types in a run,
 * preserving staged records of other entity types (e.g. paginated transactions).
 */
export async function replaceStagedSyncWriteRecords(
  db: D1Database,
  runId: string,
  entityTypes: readonly SyncEntityType[],
  records: SyncWriteRecord[],
) {
  if (entityTypes.length === 0) return;
  const createdAt = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `DELETE FROM sync_write_staging
         WHERE run_id = ?1
           AND entity_type IN (SELECT value FROM json_each(?2))`,
      )
      .bind(runId, JSON.stringify(entityTypes)),
  ];
  for (let offset = 0; offset < records.length; offset += STAGING_CHUNK_SIZE) {
    const chunk = records.slice(offset, offset + STAGING_CHUNK_SIZE);
    statements.push(
      db
        .prepare(
          `INSERT INTO sync_write_staging (run_id, entity_type, record_key, payload, created_at)
         SELECT
           ?1,
           json_extract(value, '$.entityType'),
           json_extract(value, '$.recordKey'),
           json_extract(value, '$.payload'),
           ?2
         FROM json_each(?3)
         WHERE 1
         ON CONFLICT(run_id, entity_type, record_key) DO UPDATE SET
           payload = excluded.payload,
           created_at = excluded.created_at`,
        )
        .bind(runId, createdAt, JSON.stringify(chunk)),
    );
  }
  await db.batch(statements);
}

export async function promoteStagedSyncWrite(
  db: D1Database,
  input: {
    runId: string;
    entityTypes: readonly SyncEntityType[];
    settingsGuard?: SettingsGuard;
    beforePromoteStatements?: D1PreparedStatement[];
    afterPromoteStatements?: D1PreparedStatement[];
    finalizeStatements?: D1PreparedStatement[];
  },
) {
  const entityTypes = new Set(input.entityTypes);
  const promotionStatements = ENTITY_ORDER.filter((entityType) =>
    entityTypes.has(entityType),
  ).map((entityType) => promotionStatement(db, input.runId, entityType));
  const newRecordCountStatements = Object.entries(NEW_RECORD_ENTITIES)
    .filter(([entityType]) => entityTypes.has(entityType as SyncEntityType))
    .map(([entityType, resultKey]) => ({
      resultKey,
      statement: newRecordCountStatement(
        db,
        input.runId,
        entityType as keyof typeof NEW_RECORD_ENTITIES,
      ),
    }));
  const beforePromoteStatements = [
    ...(input.settingsGuard
      ? [
          // 以無效 JSON 中止整批原子 D1 batch，避免設定變更後靜默寫入 0 筆卻回報成功，
          // 或讓 afterPromoteStatements / finalizeStatements 繼續執行。
          db
            .prepare(
              `SELECT CASE WHEN EXISTS (
                 SELECT 1 FROM connector_settings
                 WHERE connector_id = ? AND encrypted_config = ?
               ) THEN 1 ELSE json('connector settings changed') END AS valid`,
            )
            .bind(
              input.settingsGuard.connectorId,
              input.settingsGuard.encryptedConfig,
            ),
        ]
      : []),
    ...ENTITY_ORDER.filter(
      (entityType) =>
        entityTypes.has(entityType) &&
        ENTITY_CONFIG[entityType].conflictColumns.includes("account_id"),
    ).map((entityType) =>
      followMovedAccountStatement(db, input.runId, entityType),
    ),
    ...(input.beforePromoteStatements ?? []),
  ];
  const countResultOffset = beforePromoteStatements.length;
  // 保留整組原生 D1 batch：跨檔案 factories、計數 offset、promotion、
  // lifecycle reconciliation、finalize/cursor 與 cleanup 必須維持順序及同一原子邊界。
  let batchResults: D1Result[];
  try {
    batchResults = await db.batch([
      ...beforePromoteStatements,
      ...newRecordCountStatements.map(({ statement }) => statement),
      ...captureStagedActivityBefore(
        db,
        input.runId,
        Object.keys(NEW_RECORD_ENTITIES)
          .filter((entityType) => entityTypes.has(entityType as SyncEntityType))
          .map((entityType) => ({
            entityType,
            ...ENTITY_CONFIG[entityType as SyncEntityType],
          })),
      ),
      ...promotionStatements,
      ...(input.afterPromoteStatements ?? []),
      ...captureStagedActivityAfter(db, input.runId),
      ...(entityTypes.has("investment_transaction")
        ? removeDuplicateTdccReportActivity(db)
        : []),
      ...(input.finalizeStatements ?? []),
      db
        .prepare("DELETE FROM sync_write_staging WHERE run_id = ?")
        .bind(input.runId),
    ]);
  } catch (error) {
    if (input.settingsGuard) {
      const current = await db
        .prepare(
          `SELECT 1 AS valid FROM connector_settings
           WHERE connector_id = ? AND encrypted_config = ?`,
        )
        .bind(
          input.settingsGuard.connectorId,
          input.settingsGuard.encryptedConfig,
        )
        .first<{ valid: number }>()
        .catch(() => null);
      if (!current) {
        await db
          .prepare("DELETE FROM sync_write_staging WHERE run_id = ?")
          .bind(input.runId)
          .run()
          .catch(() => undefined);
        throw new ConnectorSettingsChangedError();
      }
    }
    throw error;
  }
  const newRecords = emptySyncNewRecordCounts();
  for (const [index, { resultKey }] of newRecordCountStatements.entries()) {
    const result = batchResults[countResultOffset + index] as
      { results?: Array<{ count?: number }> } | undefined;
    newRecords[resultKey] = result?.results?.[0]?.count ?? 0;
  }
  return newRecords;
}

export async function persistStagedSyncWrite(
  db: D1Database,
  input: {
    records: SyncWriteRecord[];
    settingsGuard?: SettingsGuard;
    beforePromoteStatements?: D1PreparedStatement[];
    afterPromoteStatements?: D1PreparedStatement[];
    finalizeStatements?: D1PreparedStatement[];
  },
) {
  reportSyncProgress("saving");
  const runId = crypto.randomUUID();
  await createDrizzle(db)
    .delete(syncWriteStaging)
    .where(
      lt(
        syncWriteStaging.createdAt,
        new Date(Date.now() - STAGING_RETENTION_MS).toISOString(),
      ),
    )
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });

  try {
    await stageSyncWriteRecords(db, runId, input.records);
    return await promoteStagedSyncWrite(db, {
      runId,
      entityTypes: input.records.map((record) => record.entityType),
      settingsGuard: input.settingsGuard,
      beforePromoteStatements: input.beforePromoteStatements,
      afterPromoteStatements: input.afterPromoteStatements,
      finalizeStatements: input.finalizeStatements,
    });
  } catch (error) {
    await createDrizzle(db)
      .delete(syncWriteStaging)
      .where(eq(syncWriteStaging.runId, runId))
      .run()
      .catch(() => undefined);
    throw error;
  }
}

/**
 * id 由寫入當下的帳戶組成，但對帳（例如單卡摘要帳戶併回實體卡）會把既有資料
 * 搬到別的帳戶而保留 id。來源再次送出相同 id 時沿用既有列目前的帳戶，
 * 讓計數、活動擷取與 upsert 都對到同一列，而不是新增後撞上 id 主鍵。
 */
function followMovedAccountStatement(
  db: D1Database,
  runId: string,
  entityType: SyncEntityType,
) {
  const { table } = ENTITY_CONFIG[entityType];
  return db
    .prepare(
      `UPDATE sync_write_staging
       SET payload = json_set(payload, '$.account_id', target.account_id)
       FROM ${table} target
       WHERE sync_write_staging.run_id = ?
         AND sync_write_staging.entity_type = ?
         AND target.id = json_extract(sync_write_staging.payload, '$.id')
         AND target.account_id IS NOT json_extract(sync_write_staging.payload, '$.account_id')`,
    )
    .bind(runId, entityType);
}

function newRecordCountStatement(
  db: D1Database,
  runId: string,
  entityType: keyof typeof NEW_RECORD_ENTITIES,
) {
  const config = ENTITY_CONFIG[entityType];
  const conflictMatch = config.conflictColumns
    .map(
      (column) =>
        `target.${column} = json_extract(staging.payload, '$.${column}')`,
    )
    .join(" AND ");
  return db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM sync_write_staging staging
       WHERE staging.run_id = ?
         AND staging.entity_type = ?
         AND NOT EXISTS (
           SELECT 1
           FROM ${config.table} target
           WHERE ${conflictMatch}
         )${
           // 報告已列過永豐那筆的集保買賣不算新增。
           entityType === "investment_transaction"
             ? ` AND NOT COALESCE(${stagedReportedDuplicateTdccTradeSql("staging.payload")}, 0)`
             : ""
         }`,
    )
    .bind(runId, entityType);
}

function promotionStatement(
  db: D1Database,
  runId: string,
  entityType: SyncEntityType,
) {
  const config = ENTITY_CONFIG[entityType];
  const columns = config.columns.join(", ");
  const values = config.columns
    .map((column) => `json_extract(payload, '$.${column}')`)
    .join(", ");
  const updates = config.updateColumns
    .map((column) => {
      if (entityType === "invoice" && column === "invoice_date")
        return `invoice_date = CASE
          WHEN length(invoices.invoice_date) > 10 AND length(excluded.invoice_date) = 10
            AND date(invoices.invoice_date, '+8 hours') = excluded.invoice_date
          THEN invoices.invoice_date ELSE excluded.invoice_date END`;
      if (entityType === "credit_card_bill") {
        // Partial bill responses must not erase previously confirmed fields.
        if (
          [
            "statement_amount",
            "minimum_payment",
            "paid_amount",
            "payment_due_date",
            "statement_closing_date",
          ].includes(column)
        )
          return `${column} = COALESCE(excluded.${column}, credit_card_bills.${column})`;
        if (column === "is_paid")
          return `is_paid = CASE
            WHEN credit_card_bills.is_paid = 1 OR excluded.is_paid = 1 THEN 1
            ELSE COALESCE(excluded.is_paid, credit_card_bills.is_paid)
          END`;
      }
      if (entityType === "bank_account" && column === "currency")
        return "currency = COALESCE(NULLIF(excluded.currency, ''), bank_accounts.currency)";
      if (entityType === "bank_account" && column === "inactive_at")
        // 持續停用時保留首次時間，避免每次同步都觸發分類結果全量重算。
        return `inactive_at = CASE WHEN excluded.inactive_at IS NULL
          THEN NULL ELSE COALESCE(bank_accounts.inactive_at, excluded.inactive_at) END`;
      if (entityType === "bank_account" && column.startsWith("autopay_"))
        // 來源本次沒取得扣款帳戶時整組保留；有明確結果（含未設定）時整組覆寫，
        // 避免新舊銀行代碼與末四碼混在一起。
        return `${column} = CASE WHEN excluded.autopay_status IS NULL
          THEN bank_accounts.${column} ELSE excluded.${column} END`;
      if (
        entityType === "bank_account" &&
        [
          "account_name",
          "loan_category",
          "loan_interest_rate",
          "opened_date",
          "maturity_date",
        ].includes(column)
      )
        return `${column} = COALESCE(excluded.${column}, bank_accounts.${column})`;
      if (
        entityType === "bank_balance_snapshot" &&
        [
          "payment_due_date",
          "loan_payment_amount",
          "loan_payment_status",
          "loan_installments_paid",
          "loan_installments_total",
        ].includes(column)
      )
        return `${column} = COALESCE(excluded.${column}, bank_balance_snapshots.${column})`;
      if (entityType !== "bank_transaction")
        return `${column} = excluded.${column}`;
      if (column === "transfer_peer_id")
        return "transfer_peer_id = COALESCE(excluded.transfer_peer_id, bank_transactions.transfer_peer_id)";
      if (column === "status")
        return "status = CASE WHEN bank_transactions.status = 'posted' OR excluded.status = 'posted' THEN 'posted' ELSE 'pending' END";
      if (column === "authorized_at")
        return `authorized_at = CASE
          WHEN length(bank_transactions.authorized_at) > 10
            AND (excluded.authorized_at IS NULL OR (
              length(excluded.authorized_at) = 10
              AND date(bank_transactions.authorized_at, '+8 hours') = excluded.authorized_at
            ))
            THEN bank_transactions.authorized_at
          WHEN bank_transactions.status = 'pending' AND excluded.status = 'posted'
            THEN CASE WHEN length(excluded.authorized_at) > 10
              AND length(bank_transactions.authorized_at) <= 10
              THEN excluded.authorized_at
              ELSE COALESCE(bank_transactions.authorized_at, excluded.authorized_at) END
          WHEN bank_transactions.status = 'posted' AND excluded.status = 'pending'
            THEN bank_transactions.authorized_at
          ELSE excluded.authorized_at
        END`;
      return `${column} = CASE WHEN bank_transactions.status = 'posted' AND excluded.status = 'pending' THEN bank_transactions.${column} ELSE excluded.${column} END`;
    })
    .join(", ");

  return db
    .prepare(
      `INSERT INTO ${config.table} (${columns})
     SELECT ${values}
     FROM sync_write_staging
     WHERE run_id = ? AND entity_type = ?
     ON CONFLICT(${config.conflictColumns.join(", ")}) DO UPDATE SET ${updates}`,
    )
    .bind(runId, entityType);
}
