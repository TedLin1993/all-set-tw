import {
  createDrizzle,
  isNotSupersededInvestmentTransaction,
  bankAccounts,
  manualRecurringExpenses,
  recurringExpensePeriods,
  recurringExpensePreferences,
  recurringExpenseSnapshot,
  bankTransactions,
  invoiceMatchingRules,
  invoiceTransactionPreferences,
  invoices,
} from "../../db";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  activityDateKey,
  STALE_CARD_AUTHORIZATION_MAX_DAYS,
  MANUAL_INVOICE_MATCH_MAX_DAYS,
  MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS,
  normalizeFinancialDate,
  type InvoiceMatchingRule,
  type RecurringPreferenceUpdate,
  type ManualRecurringInput,
  type RecurringExpense,
  type RecurringPeriodInput,
} from "@taiwan-fin-hub/shared";
import {
  bankTransactionDay,
  bankTransactionDaySql,
  visibleBankTransactionFilter,
} from "../bank/repository";
import { invoiceDay, invoiceDayInRange } from "../invoices/repository";
import type { MonthDateRange } from "../../platform/month-range";

const bankTx = alias(bankTransactions, "bank_tx");
const account = alias(bankAccounts, "account");

/** 跨月配對以交易日為準。投資日期依民國年與西元年分別取最早一筆再比較。 */
export async function findEarliestActivityMonth(db: D1Database) {
  const rows = await createDrizzle(db).all<{ day: string | null }>(sql`
    SELECT MIN(${bankTransactionDay}) AS day
    FROM bank_transactions txn JOIN bank_accounts account ON account.id = txn.account_id
    WHERE ${visibleBankTransactionFilter} AND ${bankTransactionDay} > ''
    UNION ALL
    SELECT MIN(${invoiceDay}) FROM invoices
    WHERE ${invoiceDay} > '' AND NOT EXISTS (
      SELECT 1 FROM invoice_transaction_preferences link
      JOIN bank_transactions txn ON txn.id = link.transaction_id
      JOIN bank_accounts account ON account.id = txn.account_id
      WHERE link.invoice_id = invoices.id AND link.decision = 'linked'
        AND ${visibleBankTransactionFilter}
    )
    UNION ALL
    SELECT MIN(effective_date) FROM investment_transactions
    WHERE effective_date >= '1' AND ${isNotSupersededInvestmentTransaction()}
    UNION ALL
    SELECT MIN(effective_date) FROM investment_transactions
    WHERE effective_date >= '0' AND effective_date < '1' AND ${isNotSupersededInvestmentTransaction()}
  `);
  return (
    rows
      .flatMap(({ day }) =>
        day ? [normalizeFinancialDate(day).slice(0, 7)] : [],
      )
      .sort()[0] ?? null
  );
}

export async function listInvoiceTransactionPreferences(
  db: D1Database,
  range?: MonthDateRange,
) {
  const drizzle = createDrizzle(db);
  return drizzle
    .select({
      invoiceId: invoiceTransactionPreferences.invoiceId,
      transactionId: invoiceTransactionPreferences.transactionId,
      decision: sql<
        "linked" | "separate"
      >`${invoiceTransactionPreferences.decision}`,
      createdAt: invoiceTransactionPreferences.createdAt,
      updatedAt: invoiceTransactionPreferences.updatedAt,
    })
    .from(invoiceTransactionPreferences)
    .where(
      and(
        // A linked transaction is at most MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS
        // before and MANUAL_INVOICE_MATCH_MAX_DAYS after its invoice date. A
        // page needs the decisions for invoices that far around its range, or
        // a transaction already linked to an earlier invoice is matched again.
        range
          ? inArray(
              invoiceTransactionPreferences.invoiceId,
              drizzle
                .select({ id: invoices.id })
                .from(invoices)
                .where(
                  invoiceDayInRange({
                    from: shiftDate(range.from, -MANUAL_INVOICE_MATCH_MAX_DAYS),
                    to: shiftDate(
                      range.to,
                      MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS,
                    ),
                  }),
                ),
            )
          : undefined,
        notExists(
          drizzle
            .select({ id: bankTx.id })
            .from(bankTx)
            .where(
              and(
                eq(bankTx.id, invoiceTransactionPreferences.transactionId),
                eq(bankTx.status, "pending"),
                isNotNull(bankTx.matchedTransactionId),
              ),
            ),
        ),
      ),
    )
    .orderBy(
      desc(invoiceTransactionPreferences.updatedAt),
      asc(invoiceTransactionPreferences.invoiceId),
    )
    .all();
}

function shiftDate(date: string, days: number) {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export async function findMappingInvoice(db: D1Database, invoiceId: string) {
  return (
    (await createDrizzle(db)
      .select({
        id: invoices.id,
        invoiceDate: invoices.invoiceDate,
        amount: invoices.amount,
        sellerName: invoices.sellerName,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .get()) ?? null
  );
}

export async function findMappingTransaction(
  db: D1Database,
  transactionId: string,
) {
  return (
    (await createDrizzle(db)
      .select({
        id: bankTx.id,
        postedDate: bankTx.postedDate,
        authorizedAt: bankTx.authorizedAt,
        amount: bankTx.amount,
        description: bankTx.description,
        counterparty: bankTx.counterparty,
        currency: bankTx.currency,
        accountType: account.accountType,
      })
      .from(bankTx)
      .innerJoin(account, eq(account.id, bankTx.accountId))
      .where(
        and(
          eq(bankTx.id, transactionId),
          or(ne(bankTx.status, "pending"), isNull(bankTx.matchedTransactionId)),
        ),
      )
      .get()) ?? null
  );
}

export async function findLinkedInvoiceId(
  db: D1Database,
  transactionId: string,
) {
  const row = await createDrizzle(db)
    .select({
      invoiceId: invoiceTransactionPreferences.invoiceId,
    })
    .from(invoiceTransactionPreferences)
    .where(
      and(
        eq(invoiceTransactionPreferences.transactionId, transactionId),
        eq(invoiceTransactionPreferences.decision, "linked"),
      ),
    )
    .get();
  return row?.invoiceId;
}

export async function upsertInvoiceTransactionPreference(
  db: D1Database,
  input: {
    invoiceId: string;
    transactionId: string | null;
    decision: "linked" | "separate";
    now: string;
  },
  rule?: Omit<InvoiceMatchingRule, "id">,
) {
  const drizzle = createDrizzle(db);
  const preference = drizzle
    .insert(invoiceTransactionPreferences)
    .values({
      invoiceId: input.invoiceId,
      transactionId: input.transactionId,
      decision: input.decision,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: invoiceTransactionPreferences.invoiceId,
      set: {
        transactionId: input.transactionId,
        decision: input.decision,
        updatedAt: input.now,
      },
    });
  if (rule) {
    await drizzle.batch([
      preference,
      drizzle
        .insert(invoiceMatchingRules)
        .values({ id: crypto.randomUUID(), ...rule })
        .onConflictDoNothing({
          target: [
            invoiceMatchingRules.sellerName,
            invoiceMatchingRules.summaryPrefix,
          ],
        }),
    ]);
  } else {
    await preference.run();
  }
}

export function listInvoiceMatchingRules(db: D1Database) {
  return createDrizzle(db)
    .select()
    .from(invoiceMatchingRules)
    .orderBy(
      invoiceMatchingRules.sellerName,
      invoiceMatchingRules.summaryPrefix,
    )
    .all();
}

export function deleteInvoiceMatchingRule(db: D1Database, id: string) {
  return createDrizzle(db)
    .delete(invoiceMatchingRules)
    .where(eq(invoiceMatchingRules.id, id))
    .run();
}

export async function listManualRecurring(db: D1Database) {
  const plans = manualRecurringExpenses;
  const tx = bankTransactions;
  const rows = await createDrizzle(db)
    .select({
      plan: plans,
      charge: {
        id: tx.id,
        amount: tx.amount,
        currency: tx.currency,
        authorizedAt: tx.authorizedAt,
        postedDate: tx.postedDate,
        status: tx.status,
      },
    })
    .from(plans)
    .leftJoin(tx, eq(tx.id, plans.transactionId))
    .orderBy(sql`manual_recurring_expenses.rowid`);
  return rows.map(
    ({
      plan: { id, name, kind, amount, interval, next, accountId, currency },
      charge,
    }) => ({
      id,
      name,
      kind,
      amount,
      interval,
      next,
      accountId,
      currency,
      source: charge
        ? {
            transactionId: charge.id,
            currency: charge.currency,
            date: activityDateKey({
              source: "bank",
              date: charge.authorizedAt || charge.postedDate || "",
              dateHasTime: true,
            }),
            amount: -charge.amount,
            pending: charge.status === "pending",
          }
        : undefined,
    }),
  );
}
export async function saveManualRecurring(
  db: D1Database,
  input: ManualRecurringInput,
  id?: string,
  source?: { currency: string; token: string; amount: number; status: string },
) {
  const client = createDrizzle(db);
  if (!id) {
    const key = crypto.randomUUID();
    if (source && input.transactionId) {
      // 讀取與寫入之間若已轉入帳、換號或重新分析，拒絕舊選擇，讓使用者重新確認。
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO manual_recurring_expenses
        (id,name,kind,amount,interval_months,next_date,account_id,currency,transaction_id)
        SELECT ?,?,?,?,?,?,txn.account_id,txn.currency,txn.id
        FROM bank_transactions txn JOIN bank_accounts account ON account.id = txn.account_id
        WHERE txn.id = ? AND txn.account_id = ? AND txn.currency = ? AND txn.amount = ?
          AND txn.status = ? AND (txn.status <> 'pending' OR txn.matched_transaction_id IS NULL) AND txn.transfer_peer_id IS NULL
          AND account.canonical_account_id IS NULL
          AND (txn.status <> 'pending' OR account.account_type IS NOT 'credit' OR
            date(${bankTransactionDaySql}, '+${STALE_CARD_AUTHORIZATION_MAX_DAYS} days') >= max(
              coalesce((SELECT CASE WHEN length(as_of_at) = 10 THEN as_of_at ELSE date(as_of_at, '+8 hours') END
                FROM bank_balance_snapshots WHERE account_id = account.id
                ORDER BY as_of_at DESC, updated_at DESC LIMIT 1), ''),
              coalesce((SELECT max(${bankTransactionDaySql}) FROM bank_transactions txn
                WHERE txn.account_id = account.id AND txn.status = 'posted'), '')
            ))
          AND NOT EXISTS (SELECT 1 FROM recurring_expense_periods WHERE transaction_id=txn.id)
          AND EXISTS (SELECT 1 FROM recurring_expense_snapshot WHERE token = ? AND analyzed_at IS NOT NULL)`,
        )
        .bind(
          key,
          input.name,
          input.kind,
          input.amount,
          input.interval,
          input.next,
          input.transactionId,
          input.accountId,
          source.currency,
          source.amount,
          source.status,
          source.token,
        )
        .run();
      return result.meta.changes ? key : null;
    }
    const result = await client
      .insert(manualRecurringExpenses)
      .values({ id: key, ...input })
      .onConflictDoNothing()
      .run();
    return result.meta.changes ? key : null;
  }
  const result = await client
    .update(manualRecurringExpenses)
    .set(input)
    .where(
      and(
        eq(manualRecurringExpenses.id, id),
        or(
          isNull(manualRecurringExpenses.transactionId),
          input.accountId
            ? eq(manualRecurringExpenses.accountId, input.accountId)
            : undefined,
        ),
      ),
    )
    .run();
  return result.meta.changes ? id : null;
}
export function deleteManualRecurring(db: D1Database, id: string) {
  return createDrizzle(db)
    .delete(manualRecurringExpenses)
    .where(eq(manualRecurringExpenses.id, id))
    .run();
}
export async function listRecurringPreferences(db: D1Database) {
  const { key, name, excluded, cancelledAt, kind, manualId, distinctId } =
    recurringExpensePreferences;
  const rows = await createDrizzle(db)
    .select({
      key,
      name,
      excluded,
      cancelledAt,
      kind,
      manualId,
      distinctId,
    })
    .from(recurringExpensePreferences);
  return Object.fromEntries(
    rows.map(({ key, ...preference }) => [key, preference]),
  );
}

export async function saveRecurringPreference(
  db: D1Database,
  accountId: string,
  { key, changes, onlyIfMissing }: RecurringPreferenceUpdate,
) {
  const client = createDrizzle(db);
  if (!onlyIfMissing) {
    // 換卡後原鍵不變，外鍵則跟隨實際扣款帳戶。
    const current = await db
      .prepare(
        "SELECT item.value ->> '$.accountId' AS id FROM recurring_expense_snapshot, json_each(items) item WHERE item.value ->> '$.key' = ?",
      )
      .bind(key)
      .first<string>("id");
    accountId = current ?? accountId;
  }
  if (onlyIfMissing) {
    const account = await client
      .select({ id: bankAccounts.id })
      .from(bankAccounts)
      .where(eq(bankAccounts.id, accountId))
      .get();
    if (!account) return;
  }
  const insert = client
    .insert(recurringExpensePreferences)
    .values({ key, accountId, ...changes });
  // 匯入舊版設定時只補空缺。正常修改只更新本次指定欄位，保留另一台裝置的其他設定。
  if (onlyIfMissing) await insert.onConflictDoNothing();
  else
    await insert.onConflictDoUpdate({
      target: recurringExpensePreferences.key,
      set: { ...changes, accountId },
    });
}

export function readRecurringSnapshot(db: D1Database) {
  return createDrizzle(db).select().from(recurringExpenseSnapshot).get();
}

// 分析期間只更新 token，讓其他裝置仍能讀取上一次的完整結果。
export async function beginRecurringSnapshot(db: D1Database, refresh: boolean) {
  const token = crypto.randomUUID();
  const insert = createDrizzle(db)
    .insert(recurringExpenseSnapshot)
    .values({ id: 1, token });
  if (refresh)
    return insert
      .onConflictDoUpdate({
        target: recurringExpenseSnapshot.id,
        set: { token },
      })
      .returning()
      .get();
  await insert.onConflictDoNothing();
  return readRecurringSnapshot(db);
}

export async function finishRecurringSnapshot(
  db: D1Database,
  token: string,
  items: RecurringExpense[],
  analyzedAt: string,
  persistLinks = false,
) {
  // 同一批次只合併成功寫入快照的來源交易，保留使用者已指定的合併或分開決定。
  const nextToken = crypto.randomUUID();
  const update = db
    .prepare(
      "UPDATE recurring_expense_snapshot SET items = ?, analyzed_at = ?, token = ? WHERE token = ?",
    )
    .bind(JSON.stringify(items), analyzedAt, nextToken, token);
  if (!persistLinks) return (await update.run()).meta.changes > 0;
  const [result] = await db.batch([
    update,
    db
      .prepare(
        `INSERT OR IGNORE INTO recurring_expense_preferences (series_key, account_id, manual_id)
      SELECT item.value ->> '$.key', plan.account_id, plan.id
      FROM recurring_expense_snapshot snapshot, json_each(snapshot.items) item,
        json_each(json_array(item.value -> '$.history', item.value -> '$.additionalCharges')) charges,
        json_each(charges.value) charge
      JOIN manual_recurring_expenses plan ON plan.transaction_id = charge.value ->> '$.transactionId'
      WHERE snapshot.token = ?
        AND NOT EXISTS (SELECT 1 FROM recurring_expense_periods p WHERE p.transaction_id = plan.transaction_id)
        AND plan.account_id = charge.value ->> '$.accountId'
      ORDER BY plan.rowid
      ON CONFLICT(series_key) DO UPDATE SET manual_id = excluded.manual_id
      WHERE manual_id IS NULL AND distinct_id IS NOT excluded.manual_id
        AND NOT EXISTS (SELECT 1 FROM recurring_expense_preferences existing WHERE existing.manual_id = excluded.manual_id)`,
      )
      .bind(nextToken),
  ]);
  return result.meta.changes > 0;
}

export async function listRecurringPeriods(db: D1Database) {
  const p = recurringExpensePeriods,
    t = bankTransactions;
  const rows = await createDrizzle(db)
    .select({
      period: p,
      tx: {
        id: t.id,
        accountId: t.accountId,
        amount: t.amount,
        currency: t.currency,
        authorizedAt: t.authorizedAt,
        postedDate: t.postedDate,
        status: t.status,
      },
    })
    .from(p)
    .innerJoin(t, eq(t.id, p.transactionId))
    .orderBy(p.due);
  return rows.map(({ period, tx }) => ({
    ...period,
    charge: {
      transactionId: tx.id,
      accountId: tx.accountId,
      date: activityDateKey({
        source: "bank",
        date: tx.authorizedAt || tx.postedDate || "",
        dateHasTime: true,
      }),
      amount: -tx.amount,
      currency: tx.currency,
      pending: tx.status === "pending",
    },
  }));
}

export async function writeRecurringPeriod(
  db: D1Database,
  input: RecurringPeriodInput,
  token: string,
) {
  const { key, due, transactionId, undo } = input;
  const change = undo
    ? db
        .prepare(
          `DELETE FROM recurring_expense_periods WHERE series_key=? AND due_date=? AND transaction_id = ? AND decision_id = ? AND EXISTS(SELECT 1 FROM recurring_expense_snapshot WHERE token=?)`,
        )
        .bind(key, due, transactionId, input.decisionId ?? null, token)
    : db
        .prepare(
          `INSERT OR IGNORE INTO recurring_expense_periods(series_key,due_date,transaction_id)
 SELECT ?,?,? FROM recurring_expense_snapshot WHERE token=? AND analyzed_at IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM manual_recurring_expenses WHERE transaction_id=?)
 AND EXISTS(SELECT 1 FROM bank_transactions WHERE id=? AND amount<0 AND transfer_peer_id IS NULL AND matched_transaction_id IS NULL)`,
        )
        .bind(key, due, transactionId, token, transactionId, transactionId);
  const [result] = await db.batch([
    change,
    db
      .prepare(
        "UPDATE recurring_expense_snapshot SET token=?, analyzed_at=CASE WHEN ? THEN NULL ELSE analyzed_at END WHERE token=? AND changes()>0",
      )
      .bind(crypto.randomUUID(), undo ? 1 : 0, token),
  ]);
  return result.meta.changes > 0;
}
