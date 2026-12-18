import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  real,
  primaryKey,
  unique,
  uniqueIndex,
  index,
  foreignKey,
  check,
} from "drizzle-orm/sqlite-core";

// SQL migrations remain authoritative for schema shape and constraints.

export const bankAccounts = sqliteTable(
  "bank_accounts",
  {
    id: text("id").notNull(),
    connectorId: text("connector_id").notNull(),
    sourceId: text("source_id").notNull(),
    institutionName: text("institution_name"),
    accountName: text("account_name"),
    accountType: text("account_type"),
    currency: text("currency")
      .notNull()
      .default(sql`'TWD'`),
    rawPayload: text("raw_payload"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    bankCode: text("bank_code"),
    accountLast4: text("account_last4"),
    canonicalAccountId: text("canonical_account_id"),
    creditLimit: integer("credit_limit"),
    loanCategory: text("loan_category"),
    loanInterestRate: real("loan_interest_rate"),
    openedDate: text("opened_date"),
    maturityDate: text("maturity_date"),
    inactiveAt: text("inactive_at"),
    autopayStatus: text("autopay_status"),
    autopayBankCode: text("autopay_bank_code"),
    autopayAccountLast4: text("autopay_account_last4"),
    autopayAccountSourceId: text("autopay_account_source_id"),
    transactionsUnavailableReason: text("transactions_unavailable_reason"),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("idx_bank_accounts_match").on(
      table.bankCode,
      table.accountLast4,
      table.currency,
    ),
    unique().on(table.connectorId, table.sourceId),
    foreignKey({
      columns: [table.canonicalAccountId],
      foreignColumns: [table.id],
    }),
    check(
      "bank_accounts_loan_category_check",
      sql`loan_category IS NULL OR loan_category IN ('housing', 'personal', 'other')`,
    ),
    check(
      "bank_accounts_check_1",
      sql`
    account_type IS NULL
    OR account_type IN ('checking', 'savings', 'credit', 'loan', 'settlement_cash', 'time_deposit', 'stored_value', 'unknown')
  `,
    ),
    check(
      "bank_accounts_autopay_status_check",
      sql`autopay_status IS NULL OR autopay_status IN ('enabled', 'none')`,
    ),
    check(
      "bank_accounts_transactions_unavailable_reason_check",
      sql`transactions_unavailable_reason IS NULL OR transactions_unavailable_reason IN ('no_permission')`,
    ),
  ],
);

export const bankAccountPaymentAccounts = sqliteTable(
  "bank_account_payment_accounts",
  {
    accountId: text("account_id").notNull(),
    paymentAccountId: text("payment_account_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.accountId] })],
);

export const bankBalanceSnapshots = sqliteTable(
  "bank_balance_snapshots",
  {
    id: text("id").notNull(),
    connectorId: text("connector_id").notNull(),
    accountId: text("account_id").notNull(),
    sourceId: text("source_id").notNull(),
    balance: integer("balance").notNull(),
    availableBalance: integer("available_balance"),
    currency: text("currency")
      .notNull()
      .default(sql`'TWD'`),
    asOfAt: text("as_of_at").notNull(),
    rawPayload: text("raw_payload"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    statementBalance: integer("statement_balance"),
    paymentDueDate: text("payment_due_date"),
    noPaymentNeeded: integer("no_payment_needed"),
    statementClosingDate: text("statement_closing_date"),
    loanPaymentAmount: integer("loan_payment_amount"),
    loanPaymentStatus: text("loan_payment_status"),
    loanInstallmentsPaid: integer("loan_installments_paid"),
    loanInstallmentsTotal: integer("loan_installments_total"),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("idx_bank_balance_snapshots_as_of").on(table.asOfAt),
    index("idx_bank_balance_snapshots_account_as_of").on(
      table.accountId,
      table.asOfAt,
    ),
    unique().on(table.connectorId, table.accountId, table.sourceId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [bankAccounts.id],
    }),
  ],
);

export const bankTransactions = sqliteTable(
  "bank_transactions",
  {
    id: text("id").notNull(),
    connectorId: text("connector_id").notNull(),
    accountId: text("account_id").notNull(),
    sourceId: text("source_id").notNull(),
    postedDate: text("posted_date"),
    authorizedAt: text("authorized_at"),
    amount: integer("amount").notNull(),
    currency: text("currency")
      .notNull()
      .default(sql`'TWD'`),
    description: text("description"),
    counterparty: text("counterparty"),
    rawPayload: text("raw_payload"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    effectiveDate: text("effective_date").generatedAlwaysAs(
      sql`COALESCE(posted_date, authorized_at, '')`,
      { mode: "virtual" },
    ),
    status: text("status")
      .notNull()
      .default(sql`'posted'`),
    transferPeerId: text("transfer_peer_id"),
    matchedTransactionId: text("matched_transaction_id"),
    cardLast4: text("card_last4"),
    cardName: text("card_name"),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    foreignKey({ columns: [table.transferPeerId], foreignColumns: [table.id] }),
    foreignKey({
      columns: [table.matchedTransactionId],
      foreignColumns: [table.id],
    }),
    index("idx_bank_transactions_transfer_peer").on(table.transferPeerId),
    uniqueIndex("idx_bank_transactions_matched_transaction")
      .on(table.matchedTransactionId)
      .where(sql`matched_transaction_id IS NOT NULL`),
    index("idx_bank_transactions_transaction_day").on(sql`
    CASE
      WHEN length(authorized_at) > 10
        THEN COALESCE(
          date(authorized_at, '+8 hours'),
          substr(authorized_at, 1, 10)
        )
      ELSE substr(COALESCE(authorized_at, posted_date), 1, 10)
    END
  `),
    index("idx_bank_transactions_status").on(
      table.connectorId,
      table.accountId,
      table.status,
    ),
    index("idx_bank_transactions_effective_updated").on(
      sql`effective_date DESC`,
      sql`updated_at DESC`,
      sql`id DESC`,
    ),
    index("idx_bank_transactions_updated_at").on(table.updatedAt),
    index("idx_bank_transactions_posted_date").on(table.postedDate),
    index("idx_bank_transactions_account_posted_date").on(
      table.accountId,
      table.postedDate,
    ),
    unique().on(table.connectorId, table.accountId, table.sourceId),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [bankAccounts.id],
    }),
    check("bank_transactions_check_1", sql`status IN ('pending', 'posted')`),
  ],
);

export const bankTransactionPreferences = sqliteTable(
  "bank_transaction_preferences",
  {
    transactionId: text("transaction_id").notNull(),
    // NULL means the user has not chosen to include or exclude this transaction.
    excludedFromCalculation: integer("excluded_from_calculation"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    note: text("note"),
  },
  (table) => [
    primaryKey({ columns: [table.transactionId] }),
    foreignKey({
      columns: [table.transactionId],
      foreignColumns: [bankTransactions.id],
    }),
    index("idx_bank_transaction_preferences_excluded").on(
      table.excludedFromCalculation,
    ),
    check(
      "bank_transaction_preferences_check_1",
      sql`excluded_from_calculation IN (0, 1)`,
    ),
    check(
      "bank_transaction_preferences_check_2",
      sql`note IS NULL OR length(trim(note)) > 0`,
    ),
  ],
);

export const creditCardBills = sqliteTable(
  "credit_card_bills",
  {
    id: text("id").notNull(),
    connectorId: text("connector_id").notNull(),
    accountId: text("account_id").notNull(),
    sourceId: text("source_id").notNull(),
    billingPeriod: text("billing_period").notNull(),
    statementAmount: integer("statement_amount"),
    minimumPayment: integer("minimum_payment"),
    paidAmount: integer("paid_amount"),
    isPaid: integer("is_paid"),
    paymentDueDate: text("payment_due_date"),
    statementClosingDate: text("statement_closing_date"),
    currency: text("currency")
      .notNull()
      .default(sql`'TWD'`),
    rawPayload: text("raw_payload"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("idx_credit_card_bills_page").on(
      sql`billing_period DESC`,
      sql`account_id ASC`,
      sql`id ASC`,
    ),
    index("idx_credit_card_bills_account_period").on(
      table.accountId,
      table.billingPeriod,
    ),
    unique().on(table.connectorId, table.accountId, table.billingPeriod),
    foreignKey({
      columns: [table.accountId],
      foreignColumns: [bankAccounts.id],
    }),
  ],
);

export const manualRecurringExpenses = sqliteTable(
  "manual_recurring_expenses",
  {
    id: text("id").primaryKey().notNull(),
    accountId: text("account_id").references(() => bankAccounts.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    kind: text("kind")
      .$type<import("@taiwan-fin-hub/shared").ManualRecurringInput["kind"]>()
      .notNull(),
    amount: real("amount").notNull(),
    interval: integer("interval_months").notNull(),
    next: text("next_date").notNull(),
    currency: text("currency").notNull().default("TWD"),
    transactionId: text("transaction_id").references(
      () => bankTransactions.id,
      { onDelete: "set null" },
    ),
  },
  (table) => [
    index("idx_manual_recurring_transaction").on(table.transactionId),
    check("manual_recurring_expenses_check_1", sql`amount > 0`),
    check(
      "manual_recurring_expenses_check_2",
      sql`interval_months IN (1, 2, 3, 6, 12)`,
    ),
  ],
);

export const recurringExpensePreferences = sqliteTable(
  "recurring_expense_preferences",
  {
    key: text("series_key").primaryKey().notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => bankAccounts.id, { onDelete: "cascade" }),
    name: text("name"),
    excluded: integer("excluded", { mode: "boolean" }).notNull().default(false),
    kind: text("kind").$type<
      import("@taiwan-fin-hub/shared").ManualRecurringInput["kind"]
    >(),
    manualId: text("manual_id")
      .unique()
      .references(() => manualRecurringExpenses.id, { onDelete: "set null" }),
    distinctId: text("distinct_id").references(
      () => manualRecurringExpenses.id,
      { onDelete: "set null" },
    ),
    cancelledAt: text("cancelled_at"),
  },
  (table) => [
    index("idx_recurring_expense_preferences_account").on(table.accountId),
    check("recurring_expense_preferences_check_1", sql`excluded IN (0, 1)`),
  ],
);

export const recurringExpenseSnapshot = sqliteTable(
  "recurring_expense_snapshot",
  {
    id: integer("id").primaryKey(),
    analyzedAt: text("analyzed_at"),
    token: text("token").notNull(),
    items: text("items", { mode: "json" }).$type<
      import("@taiwan-fin-hub/shared").RecurringExpense[]
    >(),
  },
  (table) => [
    check("recurring_expense_snapshot_check_1", sql`${table.id} = 1`),
  ],
);

export const recurringExpensePeriods = sqliteTable(
  "recurring_expense_periods",
  {
    key: text("series_key").notNull(),
    decisionId: integer("decision_id").primaryKey({ autoIncrement: true }),
    due: text("due_date").notNull(),
    transactionId: text("transaction_id")
      .notNull()
      .unique()
      .references(() => bankTransactions.id, { onDelete: "cascade" }),
  },
  (table) => [unique().on(table.key, table.due)],
);
