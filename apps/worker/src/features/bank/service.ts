import {
  deletePaymentAccountOverride,
  listBankAccounts,
  listBankTransactions,
  listBankTransactionsByIds,
  listBankTransactionsForCardPaymentReceipts,
  listBankTransactionsForRefundMatching,
  listBankTransactionsForTransferMatching,
  listBankTransactionsInRange,
  listCreditCardBills,
  listCreditCardBillsForMatching,
  listCreditCardBillsInRange,
  listDepositOutflowsForCardPaymentMatching,
  listPaymentAccountSources,
  savePaymentAccountOverride,
  type BankTransactionPageRow,
  type CreditCardBillPageCursor,
  type CreditCardBillPageRow,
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
} from "./transfer-matching";
import {
  BILL_PAYMENT_AFTER_CLOSING_FALLBACK_DAYS,
  BILL_PAYMENT_AFTER_DUE_DAYS,
  BILL_PAYMENT_BEFORE_DUE_DAYS,
  billPaymentWindow,
  CARD_PAYMENT_EARLY_RECEIPT_DAYS,
  CARD_PAYMENT_POST_LAG_DAYS,
  findAutomaticCardPaymentTransactionIds,
  isCardPaymentReceivedText,
  isDepositAccountType,
  shiftDay,
} from "./card-payment-matching";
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

type PaymentAccountSourceRows = Awaited<
  ReturnType<typeof listPaymentAccountSources>
>;

function loadPaymentAccountSources(db: D1Database) {
  return settle(listPaymentAccountSources(db));
}

export async function getBankAccounts(db: D1Database) {
  return presentBankAccounts(db, await listBankAccounts(db));
}

type BankAccountRows = Awaited<ReturnType<typeof listBankAccounts>>;

/** 帳戶顯示名稱正規化，並附上信用卡／貸款的扣款帳戶。 */
async function presentBankAccounts(
  db: D1Database,
  rows: BankAccountRows,
  paymentSources?: Promise<Settled<PaymentAccountSourceRows>>,
) {
  let sources: PaymentAccountSourceRows;
  if (paymentSources) {
    const resolved = await paymentSources;
    if (!resolved.ok) throw resolved.error;
    sources = resolved.value;
  } else {
    sources = await listPaymentAccountSources(db);
  }
  const payment = resolvePaymentAccounts(rows, sources);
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
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    listBankAccounts(db),
    listBankTransactions(db, limit + 1, cursor, range),
  ]);
  const hasMore = transactions.length > limit;
  const page = transactions.slice(0, limit);
  const [presentedAccounts, presentedTransactions] = await Promise.all([
    presentBankAccounts(db, accounts, paymentSources),
    presentBankTransactions(db, page, rules, accounts, paymentSources),
  ]);
  return {
    hasMore,
    last: page.at(-1),
    accounts: presentedAccounts,
    transactions: presentedTransactions,
  };
}

export async function getBankRange(
  db: D1Database,
  range: MonthDateRange,
  days?: string[],
  accountRows?: Awaited<ReturnType<typeof listBankAccounts>>,
) {
  const rules = loadClassificationRules(db);
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    accountRows ? Promise.resolve(accountRows) : listBankAccounts(db),
    listBankTransactionsInRange(db, range, days),
  ]);
  const [presentedAccounts, presentedTransactions] = await Promise.all([
    presentBankAccounts(db, accounts, paymentSources),
    presentBankTransactions(db, transactions, rules, accounts, paymentSources),
  ]);
  return {
    accounts: presentedAccounts,
    transactions: presentedTransactions,
  };
}

/** 依 ID 讀取可見交易，呈現與分類方式與區間讀取相同。 */
export async function getBankTransactionsByIds(db: D1Database, ids: string[]) {
  if (ids.length === 0) return [];
  const rules = loadClassificationRules(db);
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    listBankAccounts(db),
    listBankTransactionsByIds(db, ids),
  ]);
  return presentBankTransactions(
    db,
    transactions,
    rules,
    accounts,
    paymentSources,
  );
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
  paymentSources: Promise<Settled<PaymentAccountSourceRows>>,
) {
  // Page overrides load beside the transfer candidates; only candidates from
  // outside the page need a further round trip.
  const pageOverrides = loadClassificationOverrides(db, transactions);
  // The counterpart can be on another page, so expand the set before classifying.
  const [pageTransferCandidates, refundPurchaseCandidates, cardPaymentContext] =
    await Promise.all([
      loadTransferCandidates(db, transactions),
      loadRefundPurchaseCandidates(db, transactions),
      loadCardPaymentContext(db, transactions, accounts),
    ]);
  // 頁外競爭扣款先依其自身日期補齊同日互轉候選，避免分頁漏排互轉而搶走卡端入帳或帳單。
  const pageDays = new Set(
    transactions
      .map(getAutomaticTransferDay)
      .filter((day): day is string => day !== undefined),
  );
  const extraTransferDays = [
    ...new Set(
      cardPaymentContext.competingOutflows
        .map(getAutomaticTransferDay)
        .filter(
          (day): day is string => day !== undefined && !pageDays.has(day),
        ),
    ),
  ];
  const extraTransferCandidates =
    extraTransferDays.length > 0
      ? await loadTransferCandidatesForDays(db, extraTransferDays)
      : [];
  const transferById = new Map(
    pageTransferCandidates.map((transaction) => [transaction.id, transaction]),
  );
  for (const candidate of extraTransferCandidates)
    if (!transferById.has(candidate.id))
      transferById.set(candidate.id, candidate);
  const transferCandidates = [...transferById.values()];
  const transactionsById = new Map(
    transferCandidates.map((transaction) => [transaction.id, transaction]),
  );
  for (const candidate of refundPurchaseCandidates)
    if (!transactionsById.has(candidate.id))
      transactionsById.set(candidate.id, candidate);
  for (const candidate of cardPaymentContext.competingOutflows)
    if (!transactionsById.has(candidate.id))
      transactionsById.set(candidate.id, candidate);
  const transactionsForClassification = [...transactionsById.values()];
  const pageIds = new Set(transactions.map((transaction) => transaction.id));
  const aiLookupIds = [
    ...new Set([
      ...transactions.map((transaction) => transaction.id),
      ...refundPurchaseCandidates.map((transaction) => transaction.id),
    ]),
  ];
  const [
    rulesResult,
    pageOverridesResult,
    candidateOverridesResult,
    aiClassificationsResult,
    paymentSourcesResult,
  ] = await Promise.all([
    rules,
    pageOverrides,
    loadClassificationOverrides(
      db,
      transactionsForClassification.filter(
        (transaction) => !pageIds.has(transaction.id),
      ),
    ),
    settle(listAiClassifications(db, aiLookupIds)),
    paymentSources,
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
        accountType: transaction.accountType,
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
        ...(row.excludedFromCalculation === 1
          ? { excludedFromCalculation: true }
          : {}),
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
  if (
    classificationsReady &&
    (cardPaymentContext.bills.length > 0 ||
      cardPaymentContext.receipts.length > 0)
  ) {
    const paymentAccountMap = new Map<string, string | null>();
    if (paymentSourcesResult.ok) {
      for (const [cardId, resolved] of resolvePaymentAccounts(
        accounts,
        paymentSourcesResult.value,
      )) {
        paymentAccountMap.set(cardId, resolved.paymentAccountId);
      }
    }
    const outflowPoolById = new Map<string, BankTransactionPageRow>();
    for (const transaction of eligibleTransactions) {
      if (
        isDepositAccountType(transaction.accountType) &&
        transaction.amount < 0 &&
        !automaticTransferIds.has(transaction.id) &&
        !automaticCreditOffsetIds.has(transaction.id)
      ) {
        outflowPoolById.set(transaction.id, transaction);
      }
    }
    const offPageOutflows = cardPaymentContext.competingOutflows.filter(
      (transaction) => {
        if (outflowPoolById.has(transaction.id)) return false;
        if (
          automaticTransferIds.has(transaction.id) ||
          automaticCreditOffsetIds.has(transaction.id)
        )
          return false;
        const classification = classificationMap.get(transaction.id);
        return (
          transaction.calculationPreference !== 0 &&
          classification?.source !== "override" &&
          classification?.source !== "user_rule"
        );
      },
    );
    const offPageMaskedTransferIds =
      accounts.length > 0
        ? findOwnAccountMaskedTransferIds(offPageOutflows, accounts)
        : new Set<string>();
    for (const transaction of offPageOutflows) {
      if (!offPageMaskedTransferIds.has(transaction.id)) {
        outflowPoolById.set(transaction.id, transaction);
      }
    }

    const matchedCardPaymentIds = findAutomaticCardPaymentTransactionIds({
      depositOutflows: [...outflowPoolById.values()],
      cardPaymentReceipts: cardPaymentContext.receipts,
      bills: cardPaymentContext.bills,
      accounts,
      paymentAccountByCardId: paymentAccountMap,
    });
    for (const id of matchedCardPaymentIds) {
      if (pageIds.has(id)) automaticTransferIds.add(id);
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
          amount: transaction.amount,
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

/**
 * Loads every posted transaction on the visible days, so a page decides
 * transfer pairs over the same same-day candidates as a whole-month read.
 */
async function loadTransferCandidates(
  db: D1Database,
  transactions: BankTransactionPageRow[],
) {
  if (transactions.length === 0) return transactions;

  const days = new Set(
    transactions
      .map(getAutomaticTransferDay)
      .filter((day): day is string => day !== undefined),
  );
  if (days.size === 0) return transactions;

  const candidates = await loadTransferCandidatesForDays(db, [...days]);
  const byId = new Map(
    transactions.map((transaction) => [transaction.id, transaction]),
  );
  for (const candidate of candidates) {
    const day = getAutomaticTransferDay(candidate);
    if (day && days.has(day) && !byId.has(candidate.id))
      byId.set(candidate.id, candidate);
  }
  return [...byId.values()];
}

async function loadTransferCandidatesForDays(db: D1Database, days: string[]) {
  if (days.length === 0) return [];
  const daySet = new Set(days);
  try {
    const candidates = await listBankTransactionsForTransferMatching(db, [
      ...daySet,
    ]);
    return candidates.filter((candidate) => {
      const day = getAutomaticTransferDay(candidate);
      return Boolean(day && daySet.has(day));
    });
  } catch (error) {
    console.error("[transfer] load transfer candidates failed:", error);
    return [];
  }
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

type CardPaymentContext = {
  bills: CreditCardBillPageRow[];
  receipts: BankTransactionPageRow[];
  competingOutflows: BankTransactionPageRow[];
};

const EMPTY_CARD_PAYMENT_CONTEXT: CardPaymentContext = {
  bills: [],
  receipts: [],
  competingOutflows: [],
};

/**
 * 載入與可視存款負數交易重疊的信用卡帳單、卡端繳款入帳與窗口內的競爭存款扣款，
 * 讓分頁查詢與整月查詢得到相同的繳卡費判定結果。
 */
async function loadCardPaymentContext(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  accounts: BankAccountRows,
): Promise<CardPaymentContext> {
  if (!accounts.some((account) => account.accountType === "credit")) {
    return EMPTY_CARD_PAYMENT_CONTEXT;
  }
  const outflowDays = transactions
    .filter(
      (transaction) =>
        transaction.status === "posted" &&
        isDepositAccountType(transaction.accountType) &&
        Number.isFinite(transaction.amount) &&
        transaction.amount < 0,
    )
    .map(getAutomaticTransferDay)
    .filter((day): day is string => day !== undefined)
    .sort();
  if (outflowDays.length === 0) return EMPTY_CARD_PAYMENT_CONTEXT;

  const minDay = outflowDays[0]!;
  const maxDay = outflowDays.at(-1)!;
  const initialReceiptFrom = shiftDay(minDay, -CARD_PAYMENT_EARLY_RECEIPT_DAYS);
  const initialReceiptTo = shiftDay(maxDay, CARD_PAYMENT_POST_LAG_DAYS);
  try {
    const [rawReceipts, rawBills] = await Promise.all([
      listBankTransactionsForCardPaymentReceipts(db, {
        from: initialReceiptFrom,
        to: initialReceiptTo,
      }),
      listCreditCardBillsForMatching(db, {
        dueFrom: shiftDay(minDay, -BILL_PAYMENT_AFTER_DUE_DAYS),
        dueTo: shiftDay(maxDay, BILL_PAYMENT_BEFORE_DUE_DAYS + 15),
        closingFrom: shiftDay(
          minDay,
          -BILL_PAYMENT_AFTER_CLOSING_FALLBACK_DAYS,
        ),
        closingTo: maxDay,
      }),
    ]);

    let receipts = rawReceipts.filter(isCardPaymentReceivedText);
    const bills = rawBills.filter((bill) => {
      const window = billPaymentWindow(bill);
      return Boolean(window && window.from <= maxDay && window.to >= minDay);
    });
    if (receipts.length === 0 && bills.length === 0) {
      return EMPTY_CARD_PAYMENT_CONTEXT;
    }

    let competitionFrom = minDay;
    let competitionTo = maxDay;
    for (const bill of bills) {
      const window = billPaymentWindow(bill);
      if (!window) continue;
      if (window.from < competitionFrom) competitionFrom = window.from;
      if (window.to > competitionTo) competitionTo = window.to;
    }
    for (const receipt of receipts) {
      const receiptDay = getAutomaticTransferDay(receipt);
      if (!receiptDay) continue;
      const from = shiftDay(receiptDay, -CARD_PAYMENT_POST_LAG_DAYS);
      const to = shiftDay(receiptDay, CARD_PAYMENT_EARLY_RECEIPT_DAYS);
      if (from < competitionFrom) competitionFrom = from;
      if (to > competitionTo) competitionTo = to;
    }

    // 補齊競爭窗口內所有頁外扣款可配對到的卡端入帳，避免分頁查詢與整月查詢看到不同入帳集合。
    const expandedReceiptFrom = shiftDay(
      competitionFrom,
      -CARD_PAYMENT_EARLY_RECEIPT_DAYS,
    );
    const expandedReceiptTo = shiftDay(
      competitionTo,
      CARD_PAYMENT_POST_LAG_DAYS,
    );
    const needsExpandedReceipts =
      expandedReceiptFrom < initialReceiptFrom ||
      expandedReceiptTo > initialReceiptTo;

    const [competingOutflows, expandedRawReceipts] = await Promise.all([
      listDepositOutflowsForCardPaymentMatching(db, {
        from: competitionFrom,
        to: competitionTo,
      }),
      needsExpandedReceipts
        ? listBankTransactionsForCardPaymentReceipts(db, {
            from: expandedReceiptFrom,
            to: expandedReceiptTo,
          })
        : Promise.resolve(null),
    ]);
    if (expandedRawReceipts) {
      receipts = expandedRawReceipts.filter(isCardPaymentReceivedText);
    }
    return { bills, receipts, competingOutflows };
  } catch (error) {
    console.error("[card-payment] load card payment context failed:", error);
    return EMPTY_CARD_PAYMENT_CONTEXT;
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
