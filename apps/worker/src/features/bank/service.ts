import {
  deletePaymentAccountOverride,
  listBankAccounts,
  listBankTransactions,
  listBankTransactionsByIds,
  listBankTransactionsForRefundMatching,
  listBankTransactionsForTransferMatching,
  listBankTransactionsInRange,
  listCreditCardBills,
  listCreditCardBillsInRange,
  listPaymentAccountSources,
  savePaymentAccountOverride,
  type BankTransactionPageRow,
  type CreditCardBillPageCursor,
} from "./repository";
import {
  assertPaymentAccount,
  resolvePaymentAccounts,
} from "./payment-accounts";
import type { TransactionPageCursor } from "../investments/repository";
import type { MonthDateRange } from "../../platform/month-range";
import {
  normalizeBankAccountDisplay,
  normalizeBankTransactionDisplay,
} from "./display";
import { resolveCalculationExclusion } from "./calculation-service";
import {
  classificationOverrideLookupIds,
  classifyTransactions,
  type ClassificationResult,
} from "../classification/service";
import {
  listClassificationOverrides,
  listEnabledClassificationRules,
  type ClassificationRuleMatchRow,
} from "../classification/repository";
import { listAiClassifications } from "../classification/ai-repository";
import {
  findAutomaticCreditOffsetTransactionIds,
  findAutomaticTransferTransactionIds,
  findOwnAccountMaskedTransferIds,
  getAutomaticTransferDay,
  isFeeTransferAmountCompatible,
  isFxExchangeCandidatePair,
} from "./transfer-matching";
import {
  findSameDayRefundOffsetTransactionIds,
  isRefundCandidate,
  matchRefundsToPurchases,
  refundOriginalDayRange,
} from "./refund-matching";

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

// Started early and awaited later; settling keeps a rejection from going unhandled.
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function loadClassificationRules(db: D1Database) {
  // Rules do not depend on the transactions, so fetch them in the first D1 round trip.
  return settle(listEnabledClassificationRules(db));
}

export async function getBankAccounts(db: D1Database) {
  return presentBankAccounts(db, await listBankAccounts(db));
}

type BankAccountRows = Awaited<ReturnType<typeof listBankAccounts>>;

/** 帳戶顯示名稱正規化，並附上信用卡／貸款的扣款帳戶。 */
async function presentBankAccounts(db: D1Database, rows: BankAccountRows) {
  const payment = resolvePaymentAccounts(
    rows,
    await listPaymentAccountSources(db),
  );
  return rows.map((row) => ({
    ...normalizeBankAccountDisplay(row),
    ...payment.get(row.id),
  }));
}

/** 手動指定扣款帳戶；paymentAccountId 為 null 表示明確不指定。 */
export async function setPaymentAccount(
  db: D1Database,
  accountId: string,
  paymentAccountId: string | null,
) {
  assertPaymentAccount(await listBankAccounts(db), accountId, paymentAccountId);
  await savePaymentAccountOverride(
    db,
    accountId,
    paymentAccountId,
    new Date().toISOString(),
  );
}

/** 移除手動設定，改回使用銀行提供的自動扣繳帳戶。 */
export async function clearPaymentAccount(db: D1Database, accountId: string) {
  assertPaymentAccount(await listBankAccounts(db), accountId, null);
  await deletePaymentAccountOverride(db, accountId);
}

/** 由新到舊分頁；帶 range 時只在該月份區間內分頁。 */
export async function getBankPage(
  db: D1Database,
  limit: number,
  cursor?: TransactionPageCursor,
  range?: MonthDateRange,
) {
  const rules = loadClassificationRules(db);
  const [accounts, transactions] = await Promise.all([
    listBankAccounts(db),
    listBankTransactions(db, limit + 1, cursor, range),
  ]);
  const hasMore = transactions.length > limit;
  const page = transactions.slice(0, limit);
  return {
    hasMore,
    last: page.at(-1),
    accounts: await presentBankAccounts(db, accounts),
    transactions: await presentBankTransactions(db, page, rules, accounts),
  };
}

export async function getBankRange(
  db: D1Database,
  range: MonthDateRange,
  days?: string[],
  accountRows?: Awaited<ReturnType<typeof listBankAccounts>>,
) {
  const rules = loadClassificationRules(db);
  const [accounts, transactions] = await Promise.all([
    accountRows ? Promise.resolve(accountRows) : listBankAccounts(db),
    listBankTransactionsInRange(db, range, days),
  ]);
  return {
    accounts: await presentBankAccounts(db, accounts),
    transactions: await presentBankTransactions(
      db,
      transactions,
      rules,
      accounts,
    ),
  };
}

/** 依 ID 讀取可見交易，呈現與分類方式與區間讀取相同。 */
export async function getBankTransactionsByIds(db: D1Database, ids: string[]) {
  if (ids.length === 0) return [];
  const rules = loadClassificationRules(db);
  const [accounts, transactions] = await Promise.all([
    listBankAccounts(db),
    listBankTransactionsByIds(db, ids),
  ]);
  return presentBankTransactions(db, transactions, rules, accounts);
}

function loadClassificationOverrides(
  db: D1Database,
  transactions: BankTransactionPageRow[],
) {
  return settle(
    transactions.length > 0
      ? listClassificationOverrides(
          db,
          classificationOverrideLookupIds(transactions),
        )
      : Promise.resolve([]),
  );
}

async function presentBankTransactions(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  rules: Promise<Settled<ClassificationRuleMatchRow[]>>,
  accounts: BankAccountRows,
) {
  // Page overrides load beside the transfer candidates; only candidates from
  // outside the page need a further round trip.
  const pageOverrides = loadClassificationOverrides(db, transactions);
  // The counterpart can be on another page, so expand the set before classifying.
  const [transferCandidates, refundPurchaseCandidates] = await Promise.all([
    loadTransferCandidates(db, transactions),
    loadRefundPurchaseCandidates(db, transactions),
  ]);
  const transactionsById = new Map(
    transferCandidates.map((transaction) => [transaction.id, transaction]),
  );
  for (const candidate of refundPurchaseCandidates)
    if (!transactionsById.has(candidate.id))
      transactionsById.set(candidate.id, candidate);
  const transactionsForClassification = [...transactionsById.values()];
  const pageIds = new Set(transactions.map((transaction) => transaction.id));
  const [
    rulesResult,
    pageOverridesResult,
    candidateOverridesResult,
    aiClassificationsResult,
  ] = await Promise.all([
    rules,
    pageOverrides,
    loadClassificationOverrides(
      db,
      transactionsForClassification.filter(
        (transaction) => !pageIds.has(transaction.id),
      ),
    ),
    settle(
      listAiClassifications(
        db,
        transactionsForClassification.map((transaction) => transaction.id),
      ),
    ),
  ]);
  let classificationMap: Map<string, ClassificationResult>;
  let classificationsReady = true;
  try {
    if (!rulesResult.ok) throw rulesResult.error;
    if (!pageOverridesResult.ok) throw pageOverridesResult.error;
    if (!candidateOverridesResult.ok) throw candidateOverridesResult.error;
    classificationMap = classifyTransactions(
      transactionsForClassification.map((transaction) => ({
        id: transaction.id,
        description: transaction.description,
        counterparty: transaction.counterparty,
        sourceId: transaction.sourceId,
        amount: transaction.amount,
      })),
      [...pageOverridesResult.value, ...candidateOverridesResult.value],
      rulesResult.value,
    );
  } catch (error) {
    console.error("[classify] resolveClassifications failed:", error);
    classificationMap = new Map();
    classificationsReady = false;
  }
  // AI results only fill in what overrides and rules left unclassified.
  if (classificationsReady && aiClassificationsResult.ok) {
    for (const row of aiClassificationsResult.value) {
      if (!row.categoryId || !row.label) continue;
      if (classificationMap.get(row.transactionId)?.source !== "fallback")
        continue;
      classificationMap.set(row.transactionId, {
        categoryId: row.categoryId,
        label: row.label,
        source: "ai",
      });
    }
  } else if (!aiClassificationsResult.ok) {
    console.error(
      "[classify] load AI classifications failed:",
      aiClassificationsResult.error,
    );
  }

  const eligibleTransactions = transferCandidates.filter((transaction) => {
    const classification = classificationMap.get(transaction.id);
    return (
      // An explicit include preference or user classification wins.
      transaction.calculationPreference !== 0 &&
      classification?.source !== "override" &&
      classification?.source !== "user_rule"
    );
  });
  // A user rule that excludes one side from calculation (e.g. an own-account
  // transfer category) may still serve as the pairing counterpart, so the other
  // side is recognized as a transfer between own accounts. The rule-matched side
  // keeps its own classification.
  const transferPairingTransactions = transferCandidates.filter(
    (transaction) => {
      const classification = classificationMap.get(transaction.id);
      return (
        transaction.calculationPreference !== 0 &&
        (classification?.source === "user_rule"
          ? classification.excludedFromCalculation === true
          : classification?.source !== "override")
      );
    },
  );
  const automaticTransferIds = classificationsReady
    ? new Set(
        [
          ...findAutomaticTransferTransactionIds(transferPairingTransactions),
        ].filter((id) => classificationMap.get(id)?.source !== "user_rule"),
      )
    : new Set<string>();
  const automaticCreditOffsetIds = classificationsReady
    ? findAutomaticCreditOffsetTransactionIds(eligibleTransactions)
    : new Set<string>();
  if (classificationsReady && accounts.length > 0) {
    const maskedTransferCandidates = eligibleTransactions.filter(
      (transaction) => {
        if (
          !pageIds.has(transaction.id) ||
          automaticTransferIds.has(transaction.id) ||
          automaticCreditOffsetIds.has(transaction.id)
        )
          return false;
        return (
          classificationMap.get(transaction.id)?.excludedFromCalculation !==
          true
        );
      },
    );
    for (const id of findOwnAccountMaskedTransferIds(
      maskedTransferCandidates,
      accounts,
    )) {
      automaticTransferIds.add(id);
    }
  }
  const calculatedTransactions = transactionsForClassification.filter(
    (transaction) =>
      !resolveCalculationExclusion({
        ...transaction,
        classificationExcludedFromCalculation: classificationMap.get(
          transaction.id,
        )?.excludedFromCalculation,
      }),
  );
  const refundPurchaseIds = classificationsReady
    ? matchRefundsToPurchases(transactions, calculatedTransactions)
    : new Map<string, string>();
  // Month ranges hold both sides of a same-day pair, so no extra lookup is needed.
  const sameDayRefundOffsetIds = classificationsReady
    ? findSameDayRefundOffsetTransactionIds(
        calculatedTransactions.filter((transaction) => {
          const classification = classificationMap.get(transaction.id);
          return (
            // An explicit include preference or user classification wins.
            transaction.calculationPreference !== 0 &&
            classification?.source !== "override" &&
            classification?.source !== "user_rule"
          );
        }),
      )
    : new Set<string>();

  // A refund takes its purchase's category, also over an AI guess. A rule or
  // manual category still wins, and only counts as a refund when it agrees
  // with the purchase.
  const refundClassification = (
    transactionId: string,
  ): ClassificationResult | undefined => {
    const purchaseId = refundPurchaseIds.get(transactionId);
    const own = classificationMap.get(transactionId);
    const purchase = purchaseId ? classificationMap.get(purchaseId) : undefined;
    if (!own || !purchase) return own;
    if (own.source === "fallback" || own.source === "ai")
      return {
        categoryId: purchase.categoryId,
        label: purchase.label,
        source: "auto_refund",
        refund: true,
      };
    return own.categoryId === purchase.categoryId
      ? { ...own, refund: true }
      : own;
  };

  const refundOrOffsetClassification = (transactionId: string) => {
    const classification = refundClassification(transactionId);
    return classification && sameDayRefundOffsetIds.has(transactionId)
      ? { ...classification, excludedFromCalculation: true }
      : classification;
  };

  return transactions.map(
    ({
      effectiveDate: _effectiveDate,
      updatedAt: _updatedAt,
      ...transaction
    }) => {
      const classification = automaticCreditOffsetIds.has(transaction.id)
        ? {
            categoryId: "fee",
            label: "手續費",
            source: "auto_offset" as const,
            excludedFromCalculation: true,
          }
        : automaticTransferIds.has(transaction.id)
          ? {
              categoryId: "transfer",
              label: "轉帳",
              source: "auto_transfer" as const,
              excludedFromCalculation: true,
            }
          : refundOrOffsetClassification(transaction.id);
      return {
        ...normalizeBankTransactionDisplay(transaction),
        excludedFromCalculation: resolveCalculationExclusion({
          transferPeerId: transaction.transferPeerId,
          accountType: transaction.accountType,
          description: transaction.description,
          counterparty: transaction.counterparty,
          calculationPreference: transaction.calculationPreference,
          classificationExcludedFromCalculation:
            classification?.excludedFromCalculation,
        }),
        classification,
      };
    },
  );
}

async function loadTransferCandidates(
  db: D1Database,
  transactions: BankTransactionPageRow[],
) {
  if (transactions.length === 0) return transactions;

  const visibleByDayCurrency = new Map<string, BankTransactionPageRow[]>();
  const visibleByDay = new Map<string, BankTransactionPageRow[]>();
  const days = new Set<string>();
  for (const transaction of transactions) {
    const key = transferDayCurrencyKey(transaction);
    const day = getAutomaticTransferDay(transaction);
    if (!key || !day) continue;
    const list = visibleByDayCurrency.get(key) ?? [];
    list.push(transaction);
    visibleByDayCurrency.set(key, list);
    const dayList = visibleByDay.get(day) ?? [];
    dayList.push(transaction);
    visibleByDay.set(day, dayList);
    days.add(day);
  }
  if (visibleByDayCurrency.size === 0) return transactions;

  let candidates: BankTransactionPageRow[];
  try {
    candidates = await listBankTransactionsForTransferMatching(db, [...days]);
  } catch (error) {
    console.error("[transfer] load transfer candidates failed:", error);
    return transactions;
  }

  const byId = new Map(
    transactions.map((transaction) => [transaction.id, transaction]),
  );
  const secondaryExactKeys = new Set<string>();
  for (const candidate of candidates) {
    const dayCurrency = transferDayCurrencyKey(candidate);
    const day = getAutomaticTransferDay(candidate);
    if (!dayCurrency || !day) continue;
    const absAmount = Math.abs(candidate.amount);
    const sameCurrencyVisible = visibleByDayCurrency.get(dayCurrency) ?? [];
    if (
      sameCurrencyVisible.some((item) => Math.abs(item.amount) === absAmount)
    ) {
      byId.set(candidate.id, candidate);
      continue;
    }
    if (
      sameCurrencyVisible.some((item) =>
        isFeeTransferAmountCompatible(item, candidate),
      ) ||
      (visibleByDay.get(day) ?? []).some((item) =>
        isFxExchangeCandidatePair(item, candidate),
      )
    ) {
      byId.set(candidate.id, candidate);
      secondaryExactKeys.add(`${dayCurrency}\u0000${absAmount}`);
    }
  }
  // Keep exact-amount counterparts of fee/FX candidates so a paged match never
  // steals a transaction that pairs exactly on another page.
  if (secondaryExactKeys.size > 0) {
    for (const candidate of candidates) {
      if (byId.has(candidate.id)) continue;
      const dayCurrency = transferDayCurrencyKey(candidate);
      if (!dayCurrency) continue;
      if (
        secondaryExactKeys.has(
          `${dayCurrency}\u0000${Math.abs(candidate.amount)}`,
        )
      )
        byId.set(candidate.id, candidate);
    }
  }
  return [...byId.values()];
}

function transferDayCurrencyKey(transaction: BankTransactionPageRow) {
  const day = getAutomaticTransferDay(transaction);
  if (!day || !Number.isFinite(transaction.amount) || transaction.amount === 0)
    return undefined;
  const currency = transaction.currency.trim().toUpperCase();
  if (!currency) return undefined;
  return `${day}\u0000${currency}`;
}

/** Loads earlier card purchases that refunds on the page may return. */
async function loadRefundPurchaseCandidates(
  db: D1Database,
  transactions: BankTransactionPageRow[],
) {
  const refunds = transactions.filter(isRefundCandidate);
  const range = refundOriginalDayRange(refunds);
  if (!range) return [];
  try {
    return await listBankTransactionsForRefundMatching(
      db,
      [...new Set(refunds.map((refund) => refund.accountId))],
      range,
    );
  } catch (error) {
    console.error("[refund] load refund candidates failed:", error);
    return [];
  }
}

export async function getCreditCardBillPage(
  db: D1Database,
  limit: number,
  cursor?: CreditCardBillPageCursor,
) {
  const rows = await listCreditCardBills(db, limit + 1, cursor);
  const hasMore = rows.length > limit;
  const bills = rows.slice(0, limit);
  return { hasMore, bills, last: bills.at(-1) };
}

export async function getCreditCardBillsRange(
  db: D1Database,
  range: MonthDateRange,
) {
  return listCreditCardBillsInRange(db, range);
}
