import {
  createDrizzle,
  connectorSettings,
  sanitizeDatabaseError,
} from "../../db";
import { eq } from "drizzle-orm";
import type { ConnectorId } from "@taiwan-fin-hub/shared";
import {
  balanceOnlyBankConnectorIds,
  primaryBankConnectorIds,
} from "../../sources/deposit-source-registry";

export async function updateConnectorEncryptedConfig(
  db: D1Database,
  connectorId: ConnectorId,
  encryptedConfig: string,
) {
  await createDrizzle(db)
    .update(connectorSettings)
    .set({ encryptedConfig })
    .where(eq(connectorSettings.connectorId, connectorId))
    .run()
    .catch((error) => {
      throw sanitizeDatabaseError(error);
    });
}

export async function updateConnectorEncryptedConfigIfCurrent(
  db: D1Database,
  connectorId: ConnectorId,
  expectedEncryptedConfig: string,
  encryptedConfig: string,
) {
  const result = await db
    .prepare(
      `UPDATE connector_settings
       SET encrypted_config = ?
       WHERE connector_id = ? AND encrypted_config = ?`,
    )
    .bind(encryptedConfig, connectorId, expectedEncryptedConfig)
    .run();
  return result.meta.changes === 1;
}

export function connectorSettingsGuardStatement(
  db: D1Database,
  connectorId: ConnectorId,
  encryptedConfig: string,
  updatedAt: string,
) {
  // An invalid JSON branch aborts the entire atomic D1 promotion batch when
  // credentials/settings changed during the external bank request.
  return db
    .prepare(
      `SELECT CASE WHEN EXISTS (
    SELECT 1 FROM connector_settings WHERE connector_id = ? AND encrypted_config = ? AND updated_at = ?
  ) THEN 1 ELSE json('connector settings changed') END AS valid`,
    )
    .bind(connectorId, encryptedConfig, updatedAt);
}

export async function compareAndSetConnectorSecret(
  db: D1Database,
  connectorId: ConnectorId,
  previous: { encrypted_config: string; updated_at: string },
  encryptedConfig: string,
  now: string,
) {
  const result = await db
    .prepare(
      `UPDATE connector_settings SET encrypted_config = ?, updated_at = ?
    WHERE connector_id = ? AND encrypted_config = ? AND updated_at = ?`,
    )
    .bind(
      encryptedConfig,
      now,
      connectorId,
      previous.encrypted_config,
      previous.updated_at,
    )
    .run();
  if (result.meta.changes !== 1)
    throw new Error("連線設定已變更，請重新操作。");
}

// 以下 statement factories 保留原生 D1：service 將設定、cursor 與 lifecycle
// reconciliation 併入 persistence 的單一 promotion batch，不可各自 await。
export function connectorEncryptedConfigStatement(
  db: D1Database,
  connectorId: ConnectorId,
  encryptedConfig: string,
  publicConfig: string | null,
  now: string,
) {
  return db
    .prepare(
      `UPDATE connector_settings
    SET encrypted_config = ?, public_config = ?, updated_at = ?
    WHERE connector_id = ?`,
    )
    .bind(encryptedConfig, publicConfig, now, connectorId);
}

export function connectorStateStatement(
  db: D1Database,
  connectorId: ConnectorId,
  encryptedConfig: string,
  publicConfig: string | null,
  cursor: string,
  now: string,
  expectedEncryptedConfig?: string,
) {
  return db
    .prepare(
      `UPDATE connector_settings
    SET encrypted_config = ?, public_config = ?, sync_cursor = ?, updated_at = ?
    WHERE connector_id = ?${expectedEncryptedConfig === undefined ? "" : " AND encrypted_config = ?"}`,
    )
    .bind(
      encryptedConfig,
      publicConfig,
      cursor,
      now,
      connectorId,
      ...(expectedEncryptedConfig === undefined
        ? []
        : [expectedEncryptedConfig]),
    );
}

export function connectorCursorStatement(
  db: D1Database,
  connectorId: ConnectorId,
  cursor: string,
  now: string,
) {
  return db
    .prepare(
      `UPDATE connector_settings
    SET sync_cursor = ?, updated_at = ?
    WHERE connector_id = ?`,
    )
    .bind(cursor, now, connectorId);
}

/**
 * 將同一實體帳戶連結到要顯示的那一份：集保等來源連結到直接存款帳戶；
 * 只有餘額的直接存款來源則反過來連結到集保帳戶。
 */
export function linkCanonicalBankAccountsStatement(
  db: D1Database,
  settingsGuard?: { connectorId: ConnectorId; encryptedConfig: string },
) {
  const params: string[] = [];
  const bind = (value: string) => `?${params.push(value)}`;
  const primaryIds = primaryBankConnectorIds.map(bind).join(", ");
  const balanceOnlyIds = balanceOnlyBankConnectorIds.map(bind).join(", ");
  const settingsGuardSql = settingsGuard
    ? ` AND EXISTS (
        SELECT 1 FROM connector_settings
        WHERE connector_id = ${bind(settingsGuard.connectorId)}
          AND encrypted_config = ${bind(settingsGuard.encryptedConfig)}
      )`
    : "";
  return db
    .prepare(
      `UPDATE bank_accounts
    SET canonical_account_id = (
      SELECT preferred.id FROM bank_accounts preferred
      WHERE CASE
          WHEN bank_accounts.connector_id IN (${balanceOnlyIds})
            THEN preferred.connector_id = 'tdcc'
          ELSE preferred.connector_id IN (${primaryIds})
        END
        AND preferred.bank_code = bank_accounts.bank_code
        AND preferred.account_last4 = bank_accounts.account_last4
        AND preferred.currency = bank_accounts.currency
        AND (COALESCE(preferred.account_type, '') = 'time_deposit')
          = (COALESCE(bank_accounts.account_type, '') = 'time_deposit')
        AND (
          COALESCE(preferred.account_type, '') <> 'time_deposit'
          OR preferred.inactive_at IS NULL
          OR (
            preferred.opened_date = bank_accounts.opened_date
            AND preferred.maturity_date = bank_accounts.maturity_date
          )
        )
      ORDER BY
        CASE
          WHEN COALESCE(preferred.account_type, '') = 'time_deposit'
            AND preferred.opened_date = bank_accounts.opened_date
            AND preferred.maturity_date = bank_accounts.maturity_date
          THEN 0
          ELSE 1
        END,
        preferred.connector_id
      LIMIT 1
    )
    WHERE connector_id NOT IN (${primaryIds})
      AND bank_code IS NOT NULL
      AND account_last4 IS NOT NULL${settingsGuardSql}`,
    )
    .bind(...params);
}
