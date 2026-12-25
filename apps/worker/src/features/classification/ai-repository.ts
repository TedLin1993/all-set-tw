import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import {
  aiClassifications,
  aiClassificationSettings as settings,
  aiRecurringMerchants,
  bankTransactions,
  classificationCategories as categories,
  createDrizzle,
} from "../../db";

export type AiClassificationSettingsRow = typeof settings.$inferSelect;
export type AiClassificationSettingsPatch = Partial<
  Omit<AiClassificationSettingsRow, "id">
>;

export async function getAiClassificationSettings(db: D1Database) {
  const row = await createDrizzle(db)
    .select()
    .from(settings)
    .where(eq(settings.id, "default"))
    .get();
  if (!row) throw new Error("AI classification settings row is missing.");
  return row;
}

export async function updateAiClassificationSettings(
  db: D1Database,
  patch: AiClassificationSettingsPatch,
) {
  await createDrizzle(db)
    .update(settings)
    .set({ ...patch, updatedAt: patch.updatedAt ?? new Date().toISOString() })
    .where(eq(settings.id, "default"));
}

/**
 * Writes scan progress only while `scanId` is still the active scan, so a scan
 * replaced by a backfill, a clear or disabling cannot overwrite the newer state.
 */
export async function updateAiClassificationScan(
  db: D1Database,
  scanId: string,
  patch: AiClassificationSettingsPatch,
) {
  const result = await createDrizzle(db)
    .update(settings)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(and(eq(settings.id, "default"), eq(settings.scanId, scanId)))
    .run();
  return result.meta.changes > 0;
}

/** Counts calls even from a replaced scan, so the daily limit still holds. */
export async function addAiClassificationQuotaUse(
  db: D1Database,
  day: string,
  calls: number,
) {
  await db
    .prepare(
      `UPDATE ai_classification_settings
       SET quota_used = CASE WHEN quota_day = ? THEN quota_used + ? ELSE ? END,
           quota_day = ?
       WHERE id = 'default'`,
    )
    .bind(day, calls, calls, day)
    .run();
}

/** transactionIds 為 null 時讀取整張表，供全量重算避免逐筆比對識別碼。 */
export async function listAiClassifications(
  db: D1Database,
  transactionIds: string[] | null,
) {
  if (transactionIds?.length === 0) return [];
  return createDrizzle(db)
    .select({
      transactionId: aiClassifications.transactionId,
      categoryId: aiClassifications.categoryId,
      label: categories.label,
      excludedFromCalculation: aiClassifications.excludedFromCalculation,
      inputHash: aiClassifications.inputHash,
    })
    .from(aiClassifications)
    .leftJoin(categories, eq(categories.id, aiClassifications.categoryId))
    .where(
      transactionIds
        ? sql`${aiClassifications.transactionId} IN (SELECT value FROM json_each(${JSON.stringify(transactionIds)}))`
        : undefined,
    )
    .all();
}

/**
 * Saves an answer only while `scanId` is still the active scan; returns false
 * when the scan was replaced or results were cleared in the meantime.
 */
export async function upsertAiClassification(
  db: D1Database,
  scanId: string,
  input: {
    transactionId: string;
    categoryId: string | null;
    probability: number;
    excludedFromCalculation?: boolean;
    inputHash: string;
    model: string;
  },
) {
  const now = new Date().toISOString();
  const excluded = input.excludedFromCalculation ? 1 : 0;
  const result = await db
    .prepare(
      `INSERT INTO ai_classifications
         (transaction_id, category_id, probability, excluded_from_calculation, input_hash, model, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM ai_classification_settings
         WHERE id = 'default' AND scan_id = ?
       )
       ON CONFLICT (transaction_id) DO UPDATE SET
         category_id = excluded.category_id,
         probability = excluded.probability,
         excluded_from_calculation = excluded.excluded_from_calculation,
         input_hash = excluded.input_hash,
         model = excluded.model,
         updated_at = excluded.updated_at`,
    )
    .bind(
      input.transactionId,
      input.categoryId,
      input.probability,
      excluded,
      input.inputHash,
      input.model,
      now,
      now,
      scanId,
    )
    .run();
  return result.meta.changes > 0;
}

export async function deleteAllAiClassifications(db: D1Database) {
  await createDrizzle(db).delete(aiClassifications);
}

/** Every stored merchant judgment, keyed by the normalized merchant. */
export async function listAiRecurringMerchants(db: D1Database) {
  const rows = await createDrizzle(db)
    .select({
      merchant: aiRecurringMerchants.merchant,
      recurring: aiRecurringMerchants.recurring,
      name: aiRecurringMerchants.name,
    })
    .from(aiRecurringMerchants)
    .all();
  return new Map(
    rows.map((row) => [
      row.merchant,
      { recurring: row.recurring === 1, name: row.name },
    ]),
  );
}

export async function upsertAiRecurringMerchant(
  db: D1Database,
  input: {
    merchant: string;
    recurring: boolean;
    name: string | null;
    model: string;
  },
) {
  const values = {
    recurring: input.recurring ? 1 : 0,
    name: input.name,
    model: input.model,
    // Stamped when written, so an analysis that missed the row started earlier.
    createdAt: sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  };
  await createDrizzle(db)
    .insert(aiRecurringMerchants)
    .values({ merchant: input.merchant, ...values })
    .onConflictDoUpdate({ target: aiRecurringMerchants.merchant, set: values });
}

/** Whether answers were stored after the last recurring expense analysis. */
export async function hasUnappliedRecurringMerchants(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT EXISTS (
         SELECT 1 FROM ai_recurring_merchants
         WHERE created_at >= COALESCE(
           (SELECT analyzed_at FROM recurring_expense_snapshot), '')
       ) AS unapplied`,
    )
    .first<{ unapplied: number }>();
  return row?.unapplied === 1;
}

/** Changes whenever a sync writes transactions; empty when there are none. */
export async function readRecurringMerchantWatermark(db: D1Database) {
  const row = await db
    .prepare("SELECT MAX(updated_at) AS watermark FROM bank_transactions")
    .first<{ watermark: string | null }>();
  return row?.watermark ?? "";
}

/** Leaves `updated_at` alone: it tells whether a classification scan stalled. */
export async function saveRecurringMerchantWatermark(
  db: D1Database,
  merchantWatermark: string,
) {
  await createDrizzle(db)
    .update(settings)
    .set({ merchantWatermark })
    .where(eq(settings.id, "default"));
}

/** Ids among the given transactions first written at or after `since`. */
export async function listBankTransactionIdsCreatedSince(
  db: D1Database,
  transactionIds: string[],
  since: string,
) {
  if (transactionIds.length === 0) return new Set<string>();
  const rows = await createDrizzle(db)
    .select({ id: bankTransactions.id })
    .from(bankTransactions)
    .where(
      and(
        gte(bankTransactions.createdAt, since),
        sql`${bankTransactions.id} IN (SELECT value FROM json_each(${JSON.stringify(transactionIds)}))`,
      ),
    )
    .all();
  return new Set(rows.map((row) => row.id));
}

export async function countAiClassifications(db: D1Database) {
  const drizzle = createDrizzle(db);
  const [classified, undetermined] = await Promise.all([
    drizzle
      .select({ count: sql<number>`COUNT(*)` })
      .from(aiClassifications)
      .where(isNotNull(aiClassifications.categoryId))
      .get(),
    drizzle
      .select({ count: sql<number>`COUNT(*)` })
      .from(aiClassifications)
      .where(isNull(aiClassifications.categoryId))
      .get(),
  ]);
  return {
    classified: classified?.count ?? 0,
    undetermined: undetermined?.count ?? 0,
  };
}

/** Changes whenever a sync writes transactions or invoices, or a mapping moves. */
export async function readAiClassificationWatermark(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT
         COALESCE((SELECT MAX(updated_at) FROM bank_transactions), '') || '|' ||
         COALESCE((SELECT MAX(updated_at) FROM invoices), '') || '|' ||
         COALESCE((SELECT MAX(updated_at) FROM invoice_transaction_preferences), '') || '|' ||
         (SELECT COUNT(*) FROM invoice_matching_rules)
         AS watermark`,
    )
    .first<{ watermark: string }>();
  return row?.watermark ?? "";
}

/** Month (YYYY-MM) of the oldest bank transaction, or null when there is none. */
export async function findEarliestBankTransactionMonth(db: D1Database) {
  const row = await db
    .prepare(
      "SELECT MIN(substr(COALESCE(authorized_at, posted_date), 1, 7)) AS month FROM bank_transactions",
    )
    .first<{ month: string | null }>();
  return row?.month ?? null;
}
