export const queryKeys = {
  releases: ["releases"] as const,
  runtime: ["runtime"] as const,
  summary: ["summary"] as const,
  bank: ["bank"] as const,
  bankAccounts: ["bank", "accounts"] as const,
  bankRange: (from: string, to: string) => ["bank", "range", from, to] as const,
  bankTransactions: (ids: readonly string[]) =>
    ["bank", "transactions", ...ids] as const,
  bills: ["creditCardBills"] as const,
  billsRange: (from: string, to: string) =>
    ["creditCardBills", "range", from, to] as const,
  investments: ["investments"] as const,
  investmentTransactions: ["investment-transactions"] as const,
  investmentTransactionsRange: (from: string, to: string) =>
    ["investment-transactions", "range", from, to] as const,
  invoices: ["invoices"] as const,
  invoicesRange: (from: string, to: string) =>
    ["invoices", "range", from, to] as const,
  invoiceDetail: (invoiceId: string) =>
    ["invoices", "detail", invoiceId] as const,
  invoiceTransactionMappings: ["invoice-transaction-mappings"] as const,
  invoiceMatchingRules: ["invoice-matching-rules"] as const,
  invoiceTransactionMappingsRange: (from: string, to: string) =>
    ["invoice-transaction-mappings", "range", from, to] as const,
  manualAssets: ["manualAssets"] as const,
  exchangeRates: ["exchange-rates"] as const,
  exchangeRateCurrencies: ["exchange-rates", "currencies"] as const,
  netWorthHistory: ["netWorthHistory"] as const,
  syncJobs: ["sync-jobs"] as const,
  bankNotice: (id: string, lastRunAt: string) =>
    ["bank-notice", id, lastRunAt] as const,
  latestSyncReport: ["sync-reports", "latest"] as const,
  syncReportActivities: (batchId: string) =>
    ["sync-reports", batchId, "activities"] as const,
  syncSchedule: ["sync-schedule"] as const,
  notifications: ["notifications"] as const,
  classificationCategories: ["classification-categories"] as const,
  classificationRules: ["classification-rules"] as const,
  aiClassification: ["ai-classification"] as const,
  mcpAuthStatus: ["mcp-auth-status"] as const,
  connectorSettings: (id: string) => ["connector-settings", id] as const,
  connectorDataSummary: (id: string) => ["connector-data-summary", id] as const,
  manualAssetHistory: (id: string) => ["manualAssetHistory", id] as const,
};
