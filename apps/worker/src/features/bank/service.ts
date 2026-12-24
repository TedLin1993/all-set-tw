import {
  resultStartDay,
  pendingRevision,
  publishBankResults,
  type BankMatch,
  type BankResult,
} from "./result-repository";
import {
  listVisibleTransactions,
  deletePaymentAccountOverride,
  listBankAccounts,
  listBankTransactions,
  listBankTransactionsByIds,
  listBankTransactionsForRefundMatching,
  listBankTransactionsForTransferMatching,
  listBankTransactionsInRange,
  listCreditCardBills,
  listCreditCardBillsForMatching,
  listCreditCardBillsInRange,
  listLatestPostedDaysByAccountIds,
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
  isAiClassifiable,
  type ClassificationResult,
} from "../classification/service";
import {
  listClassificationOverrides,
  listEnabledClassificationRules,
} from "../classification/repository";
import { listAiClassifications } from "../classification/ai-repository";
import {
  findAutomaticCreditOffsetPairs,
  findAutomaticTransferPairs,
  findOwnAccountMaskedTransferIds,
  getAutomaticTransferDay,
} from "./transfer-matching";
import {
  CARD_PAYMENT_EARLY_RECEIPT_DAYS,
  CARD_PAYMENT_POST_LAG_DAYS,
  findAutomaticCardPaymentTransactionIds,
  isCardPaymentReceivedText,
  isDepositAccountType,
  shiftDay,
  type CardPaymentBill,
} from "./card-payment-matching";
import {
  findSameDayRefundOffsetTransactionIds,
  isRefundCandidate,
  matchRefundsToPurchases,
  refundOriginalDayRange,
} from "./refund-matching";
import {
  findStaleCardAuthorizationIds,
  isCardAuthorizationPending,
  resolveSyncedDayByAccountId,
} from "./stale-authorization";

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

// Started early and awaited later; settling keeps a rejection from going unhandled.
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function loadClassificationRules(db: D1Database) {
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
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    listBankAccounts(db),
    listBankTransactions(db, limit + 1, cursor, range),
  ]);
  const hasMore = transactions.length > limit;
  const page = transactions.slice(0, limit);
  const [presentedAccounts, presentedTransactions] = await Promise.all([
    presentBankAccounts(db, accounts, paymentSources),
    presentBankTransactions(db, page, accounts, paymentSources),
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
  const paymentSources = loadPaymentAccountSources(db);
  const [accounts, transactions] = await Promise.all([
    accountRows ? Promise.resolve(accountRows) : listBankAccounts(db),
    listBankTransactionsInRange(db, range, days),
  ]);
  const [presentedAccounts, presentedTransactions] = await Promise.all([
    presentBankAccounts(db, accounts, paymentSources),
    presentBankTransactions(db, transactions, accounts, paymentSources),
  ]);
  return {
    accounts: presentedAccounts,
    transactions: presentedTransactions,
  };
}

/** 依 ID 讀取可見交易，呈現與分類方式與區間讀取相同。 */
export async function getBankTransactionsByIds(db: D1Database, ids: string[]) {
  if (ids.length === 0) return [];
  const transactions = await listBankTransactionsByIds(db, ids);
  const stored = readPublishedResults(transactions);
  if (stored) return stored;
  return presentBankTransactions(
    db,
    transactions,
    await listBankAccounts(db),
    loadPaymentAccountSources(db),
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

/** 只發布完整計算，讀取時的容錯結果不可寫回。 */
export async function refreshBankResults(db: D1Database) {
  const state = await pendingRevision(db);
  if (!state) return;
  const { revision } = state;
  const start = await resultStartDay(
    db,
    state.start,
    CARD_PAYMENT_POST_LAG_DAYS + CARD_PAYMENT_EARLY_RECEIPT_DAYS,
  );
  const [rows, accounts] = await Promise.all([
    listVisibleTransactions(db, start),
    listBankAccounts(db),
  ]);
  const matches: BankMatch[] = [];
  const computed = await presentBankTransactions(
    db,
    rows,
    accounts,
    loadPaymentAccountSources(db),
    matches,
    !start,
  );
  const results = computed.map((row) => {
    if (!row.classification)
      throw new Error("Missing transaction classification");
    return { ...row, classification: row.classification };
  });
  const ids = new Set(rows.map((row) => row.id));
  await publishBankResults(
    db,
    revision,
    start,
    results,
    matches.filter((m) => ids.has(m.id)),
  );
}

export async function safelyRefreshBankResults(db: D1Database) {
  try {
    await refreshBankResults(db);
  } catch {
    console.error("[bank] 無法更新交易計算結果，暫用即時計算");
  }
}

const WRITE_SETTLE_MS = 3_000;

/** 連續寫入只由最後一次重算；等待期間版號再變動時，交給後面的寫入或 Cron。 */
export async function refreshBankResultsAfterWrite(
  db: D1Database,
  waitForWrites = () =>
    new Promise<void>((resolve) => setTimeout(resolve, WRITE_SETTLE_MS)),
) {
  try {
    const before = await pendingRevision(db);
    if (!before) return;
    await waitForWrites();
    if ((await pendingRevision(db))?.revision !== before.revision) return;
  } catch {
    console.error("[bank] 無法檢查交易計算版號，留待 Cron 補算");
    return;
  }
  await safelyRefreshBankResults(db);
}

type TransactionWithResult = BankTransactionPageRow & {
  storedResult: BankResult | null;
};
function readPublishedResults(rows: TransactionWithResult[]) {
  if (rows.every((row) => row.storedResult)) {
    return rows.map(
      ({ effectiveDate: _date, updatedAt: _updated, storedResult, ...tx }) => ({
        ...normalizeBankTransactionDisplay(tx),
        ...storedResult!,
      }),
    );
  }
  return null;
}

async function presentBankTransactions(
  db: D1Database,
  rows: TransactionWithResult[],
  accounts: BankAccountRows,
  paymentSources: Promise<Settled<PaymentAccountSourceRows>>,
  matches?: BankMatch[],
  complete = false,
) {
  if (!matches) {
    const stored = readPublishedResults(rows);
    if (stored) return stored;
  }
  const transactions = rows.map(({ storedResult: _result, ...row }) => row);
  const rules = loadClassificationRules(db);
  // Page overrides load beside the transfer candidates; only candidates from
  // outside the page need a further round trip.
  const pageOverrides = complete
    ? settle(listClassificationOverrides(db, null))
    : loadClassificationOverrides(db, transactions);
  const [matching, refundPurchaseCandidates] = await Promise.all([
    loadMatchingContext(
      db,
      transactions,
      accounts,
      paymentSources,
      complete,
      !!matches,
    ),
    complete ? [] : loadRefundPurchaseCandidates(db, transactions, !!matches),
  ]);
  const transferCandidates = matching.transactions;
  const transactionsById = new Map(
    transferCandidates.map((row) => [row.id, row]),
  );
  for (const row of refundPurchaseCandidates) transactionsById.set(row.id, row);
  const transactionsForClassification = [...transactionsById.values()];
  const pageIds = new Set(transactions.map((row) => row.id));
  const [
    rulesResult,
    pageOverridesResult,
    candidateOverridesResult,
    aiClassificationsResult,
    latestPostedDays,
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
      listAiClassifications(db, complete ? null : [...transactionsById.keys()]),
    ),
    loadLatestPostedDaysForPendingCards(
      db,
      transactionsForClassification,
      !!matches,
    ),
  ]);
  const syncedDayByAccountId = resolveSyncedDayByAccountId(
    accounts,
    latestPostedDays,
  );
  const stalePendingIds = findStaleCardAuthorizationIds(
    transactionsForClassification,
    syncedDayByAccountId,
  );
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
    if (matches) throw error;
    console.error("[classify] resolveClassifications failed:", error);
    classificationMap = new Map();
    classificationsReady = false;
  }
  // AI results fill in what overrides and rules left unclassified, and replace
  // system rules that keep the money in calculation; an undetermined answer
  // keeps the rule.
  if (classificationsReady && aiClassificationsResult.ok) {
    for (const row of aiClassificationsResult.value) {
      if (!row.categoryId || !row.label) continue;
      if (!isAiClassifiable(classificationMap.get(row.transactionId))) continue;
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
    if (matches) throw aiClassificationsResult.error;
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
  const transfers = classificationsReady
    ? findAutomaticTransferPairs(transferPairingTransactions)
    : [];
  const offsets = classificationsReady
    ? findAutomaticCreditOffsetPairs(eligibleTransactions)
    : [];
  const automaticTransferIds = new Set(
    transfers
      .flat()
      .filter((id) => classificationMap.get(id)?.source !== "user_rule"),
  );
  const automaticCreditOffsetIds = new Set(offsets.flat());
  for (const [id, peer] of transfers)
    matches?.push({ id, peer, type: "transfer" });
  for (const [id, peer] of offsets)
    matches?.push({ id, peer, type: "credit_offset" });
  if (classificationsReady) {
    const maskedTransferIds = findOwnAccountMaskedTransferIds(
      eligibleTransactions,
      accounts,
    );
    for (const id of maskedTransferIds) {
      if (!classificationMap.get(id)?.excludedFromCalculation)
        automaticTransferIds.add(id);
    }

    if (matching.receipts.length || matching.bills.length) {
      const payments = new Map<string, BankMatch>();
      const matched = findAutomaticCardPaymentTransactionIds({
        onMatch: (id, target) => {
          if (!payments.has(id))
            payments.set(id, { id, type: "card_payment", ...target });
        },
        depositOutflows: eligibleTransactions.filter(
          (tx) =>
            !automaticTransferIds.has(tx.id) &&
            !maskedTransferIds.has(tx.id) &&
            !automaticCreditOffsetIds.has(tx.id),
        ),
        cardPaymentReceipts: matching.receipts,
        bills: matching.bills,
        paymentAccountByCardId: matching.paymentAccountByCardId,
      });
      matches?.push(...payments.values());
      for (const id of matched) automaticTransferIds.add(id);
    }
  }
  const calculatedTransactions = transactionsForClassification.filter(
    (transaction) =>
      !resolveCalculationExclusion({
        ...transaction,
        stalePending: stalePendingIds.has(transaction.id),
        classificationExcludedFromCalculation: classificationMap.get(
          transaction.id,
        )?.excludedFromCalculation,
      }),
  );
  const refundPurchaseIds = classificationsReady
    ? matchRefundsToPurchases(transactions, calculatedTransactions)
    : new Map<string, string>();
  for (const [id, peer] of refundPurchaseIds)
    matches?.push({ id, peer, type: "refund" });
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
        (id, peer) => matches?.push({ id, peer, type: "refund_offset" }),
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
      const stalePending = stalePendingIds.has(transaction.id);
      return {
        ...normalizeBankTransactionDisplay(transaction),
        ...(stalePending ? { stalePending: true } : {}),
        excludedFromCalculation: resolveCalculationExclusion({
          transferPeerId: transaction.transferPeerId,
          accountType: transaction.accountType,
          amount: transaction.amount,
          description: transaction.description,
          counterparty: transaction.counterparty,
          calculationPreference: transaction.calculationPreference,
          classificationExcludedFromCalculation:
            classification?.excludedFromCalculation,
          stalePending,
        }),
        classification,
      };
    },
  );
}

/** 所有同日互轉與卡費候選共用一次交易查詢，包含頁外扣款的同日對手。 */
async function loadMatchingContext(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  accounts: BankAccountRows,
  paymentSources: Promise<Settled<PaymentAccountSourceRows>>,
  complete: boolean,
  strict: boolean,
) {
  const paymentAccountByCardId = new Map<string, string | null>();
  const days = new Set<string>();
  const outflowDays = new Set<string>();
  const payerIds = new Set<string>();
  const hasCards = accounts.some((row) => row.accountType === "credit");
  for (const tx of transactions) {
    const day = getAutomaticTransferDay(tx);
    if (!day || !Number.isFinite(Date.parse(day))) continue;
    days.add(day);
    if (
      hasCards &&
      tx.status === "posted" &&
      tx.amount < 0 &&
      isDepositAccountType(tx.accountType)
    ) {
      outflowDays.add(day);
      payerIds.add(tx.accountId);
    }
  }
  let bills: CardPaymentBill[] = [];
  if (outflowDays.size) {
    const sources = await paymentSources;
    if (strict && !sources.ok) throw sources.error;
    if (sources.ok) {
      const resolved = resolvePaymentAccounts(accounts, sources.value);
      for (const card of accounts) {
        if (card.accountType === "credit")
          paymentAccountByCardId.set(
            card.id,
            resolved.get(card.id)?.paymentAccountId ?? null,
          );
      }
    }
    const cardIds = [...paymentAccountByCardId]
      .filter(([, payer]) => payer !== null && payerIds.has(payer))
      .map(([id]) => id);
    try {
      bills = await listCreditCardBillsForMatching(db, cardIds);
    } catch (error) {
      if (strict) throw error;
      console.error("[card-payment] load bills failed:", error);
    }

    if (complete)
      return {
        transactions,
        bills,
        paymentAccountByCardId,
        receipts: transactions.filter(
          (tx) =>
            tx.calculationPreference !== 0 && isCardPaymentReceivedText(tx),
        ),
      };
    // 扣款 → 入帳 → 競爭扣款，雙向唯一只需查這兩步，不會沿配對鏈重分配。
    const span = CARD_PAYMENT_POST_LAG_DAYS + CARD_PAYMENT_EARLY_RECEIPT_DAYS;
    for (const day of outflowDays) {
      for (let offset = -span; offset <= span; offset++)
        days.add(shiftDay(day, offset));
    }
    // 入帳歸屬需要相鄰帳期；只有覆蓋本次扣款日的帳單需要載入窗口內交易。
    const visibleDays = [...outflowDays];
    for (const bill of bills) {
      if (!visibleDays.some((day) => day >= bill.from && day <= bill.to))
        continue;
      const to = shiftDay(bill.to, CARD_PAYMENT_POST_LAG_DAYS);
      for (
        let day = shiftDay(bill.from, -CARD_PAYMENT_EARLY_RECEIPT_DAYS);
        day <= to;
        day = shiftDay(day, 1)
      )
        days.add(day);
    }
  }

  try {
    const candidates = complete
      ? []
      : await listBankTransactionsForTransferMatching(db, [...days]);
    const byId = new Map(transactions.map((tx) => [tx.id, tx]));
    for (const tx of candidates) {
      const day = getAutomaticTransferDay(tx);
      if (day && days.has(day)) byId.set(tx.id, tx);
    }
    const rows = [...byId.values()];
    return {
      transactions: rows,
      bills,
      paymentAccountByCardId,
      receipts: outflowDays.size
        ? rows.filter(
            (tx) =>
              tx.calculationPreference !== 0 && isCardPaymentReceivedText(tx),
          )
        : [],
    };
  } catch (error) {
    if (strict) throw error;
    console.error("[transfer] load matching transactions failed:", error);
    return { transactions, bills: [], receipts: [], paymentAccountByCardId };
  }
}

/** Loads earlier card purchases that refunds on the page may return. */
async function loadRefundPurchaseCandidates(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  strict: boolean,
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
    if (strict) throw error;
    console.error("[refund] load refund candidates failed:", error);
    return [];
  }
}

/** Loads latest posted dates for card accounts with pending authorizations across page and out-of-page candidates. */
async function loadLatestPostedDaysForPendingCards(
  db: D1Database,
  transactions: BankTransactionPageRow[],
  strict: boolean,
) {
  const pendingAccountIds = [
    ...new Set(
      transactions.filter(isCardAuthorizationPending).map((tx) => tx.accountId),
    ),
  ];
  if (pendingAccountIds.length === 0) return new Map<string, string>();
  try {
    return await listLatestPostedDaysByAccountIds(db, pendingAccountIds);
  } catch (error) {
    if (strict) throw error;
    console.error("[stale-auth] load latest posted days failed:", error);
    return new Map<string, string>();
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
