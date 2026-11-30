export type TransferMatchTransaction = {
  id: string;
  connectorId?: string | null;
  transferPeerId?: string | null;
  accountId: string;
  accountLast4?: string | null;
  amount: number;
  currency: string;
  accountType?: string | null;
  authorizedAt?: string | null;
  postedDate?: string | null;
  status?: string | null;
  description?: string | null;
  counterparty?: string | null;
};

export type OwnDepositAccount = {
  id: string;
  accountType?: string | null;
  accountLast4?: string | null;
  currency: string;
};

type TransferCandidateGroup = {
  positive: TransferMatchTransaction[];
  negative: TransferMatchTransaction[];
};

const CREDIT_FEE_REDUCTION_PATTERN = /減免|折抵|回饋|退回|退費/u;

/** 台幣跨行提款／轉帳／通匯在無末四碼輔助時容許的手續費上限。 */
export const MAX_TWD_TRANSFER_FEE = 30;

/** 任一邊摘要含對方帳戶遮罩末四碼時，台幣轉帳／匯款容許的手續費上限。 */
export const MAX_TWD_TRANSFER_FEE_WITH_LAST4 = 100;

const OWN_DEPOSIT_ACCOUNT_TYPES = new Set([
  "checking",
  "savings",
  "settlement_cash",
]);

const TRANSFER_TEXT_PATTERN =
  /(?:轉帳|轉入|轉出|轉存|跨轉|跨行|匯款|匯入|匯出|通匯|網銀轉|行動轉|\batm\b|transfer|remit)/iu;

const SINGLE_SIDE_EXCLUDE_PATTERN = /(?:手續費|服務費|信用卡|卡費|還款)/u;

const FEE_ONLY_TEXT_PATTERN = /(?:手續費|服務費)/u;

const FX_EXCHANGE_TEXT_PATTERN =
  /(?:換匯|結購|結售|買匯|賣匯|外幣買賣|外匯買賣|匯兌|\bfx\s?exchange\b|\bcurrency\s?exchange\b)/iu;

const FX_SUPPORTING_TEXT_PATTERN =
  /(?:外幣|外匯|美金|美元|日幣|日圓|歐元|港幣|澳幣|英鎊|人民幣|加幣|瑞郎|新幣|\b(?:usd|jpy|eur|hkd|aud|gbp|cny|cad|chf|sgd|twd)\b)/iu;

const FX_EXCLUDE_TEXT_PATTERN =
  /(?:手續費|服務費|利息|股息|股利|配息|薪資|獎金|卡費|信用卡|還款)/u;

/** 同銀行跨幣別即時換匯容許的交易時間差（60 秒）。 */
const FX_SAME_MINUTE_WINDOW_MS = 60_000;

const MASKED_ACCOUNT_LAST4_PATTERN = /(?:[*•●]{3,}|[xX]{3,})(\d{4})(?!\d)/gu;

/**
 * Finds deterministic pairs of posted transactions that may represent a
 * transfer between two accounts. A pair must share the stored financial date
 * (using authorizedAt before postedDate, matching the date shown in Activity)
 * and currency while having opposite signs and different accounts. The accounts
 * may belong to the same bank. Credit-account transactions are ignored because
 * their signed entries commonly represent card payments or refunds rather than
 * account-to-account transfers.
 *
 * Exact-amount pairs are matched first. Remaining TWD transactions can still
 * pair when the outgoing leg exceeds the incoming leg by a transfer fee
 * (either when one side carries the counterparty's masked last-4 digits or when
 * both sides describe a transfer within the common TWD fee cap).
 */
export function findAutomaticTransferPairs(
  transactions: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  const byId = new Map(
    transactions.map((transaction) => [transaction.id, transaction]),
  );
  const explicitPairs: Array<readonly [string, string]> = [];
  const reserved = new Set<string>();
  for (const transaction of transactions) {
    if (
      transaction.accountType !== "time_deposit" ||
      !transaction.transferPeerId
    )
      continue;
    const peer = byId.get(transaction.transferPeerId);
    if (
      !peer ||
      peer.accountType === "time_deposit" ||
      peer.accountType === "credit" ||
      transaction.accountId === peer.accountId ||
      transaction.status !== "posted" ||
      peer.status !== "posted" ||
      !Number.isFinite(transaction.amount) ||
      transaction.amount === 0 ||
      transaction.amount !== -peer.amount ||
      transaction.currency !== peer.currency ||
      !getAutomaticTransferDay(transaction) ||
      getAutomaticTransferDay(transaction) !== getAutomaticTransferDay(peer) ||
      reserved.has(peer.id) ||
      reserved.has(transaction.id)
    )
      continue;
    // Never choose among multiple deposit events claiming the same demand leg.
    if (
      transactions.filter((other) => other.transferPeerId === peer.id)
        .length !== 1
    )
      continue;
    explicitPairs.push([transaction.id, peer.id]);
    reserved.add(transaction.id);
    reserved.add(peer.id);
  }
  const exactGroups = new Map<string, TransferCandidateGroup>();
  const remainingCandidates: TransferMatchTransaction[] = [];

  for (const transaction of transactions) {
    if (
      reserved.has(transaction.id) ||
      transaction.accountType === "time_deposit"
    )
      continue;
    if (transaction.status !== "posted") continue;
    if (transaction.accountType === "credit") continue;
    if (!Number.isFinite(transaction.amount) || transaction.amount === 0)
      continue;

    const day = getAutomaticTransferDay(transaction);
    if (!day) continue;

    const currency = transaction.currency.trim().toUpperCase();
    if (!currency) continue;

    const key = [day, currency, Math.abs(transaction.amount)].join("\u0000");
    const group = exactGroups.get(key) ?? { positive: [], negative: [] };
    if (transaction.amount > 0) group.positive.push(transaction);
    else group.negative.push(transaction);
    exactGroups.set(key, group);
    remainingCandidates.push(transaction);
  }

  const exactPairs = [...exactGroups.values()].flatMap(
    ({ positive, negative }) => pairCrossAccountCandidates(positive, negative),
  );
  for (const [positiveId, negativeId] of exactPairs) {
    reserved.add(positiveId);
    reserved.add(negativeId);
  }

  const feeGroups = new Map<string, TransferCandidateGroup>();
  for (const transaction of remainingCandidates) {
    if (reserved.has(transaction.id)) continue;
    const currency = transaction.currency.trim().toUpperCase();
    if (currency !== "TWD") continue;
    const day = getAutomaticTransferDay(transaction);
    if (!day) continue;

    const key = `${day}\u0000${currency}`;
    const group = feeGroups.get(key) ?? { positive: [], negative: [] };
    if (transaction.amount > 0) group.positive.push(transaction);
    else group.negative.push(transaction);
    feeGroups.set(key, group);
  }

  const feePairs = [...feeGroups.values()].flatMap(({ positive, negative }) =>
    pairFeeTransferCandidates(positive, negative),
  );
  for (const [positiveId, negativeId] of feePairs) {
    reserved.add(positiveId);
    reserved.add(negativeId);
  }

  const fxGroups = new Map<string, TransferCandidateGroup>();
  for (const transaction of remainingCandidates) {
    if (reserved.has(transaction.id)) continue;
    if (
      !transaction.connectorId ||
      transaction.accountType === "loan" ||
      transaction.accountType === "stored_value"
    )
      continue;
    const day = getAutomaticTransferDay(transaction);
    if (!day) continue;

    const key = `${day}\u0000${transaction.connectorId}`;
    const group = fxGroups.get(key) ?? { positive: [], negative: [] };
    if (transaction.amount > 0) group.positive.push(transaction);
    else group.negative.push(transaction);
    fxGroups.set(key, group);
  }

  const fxPairs = [...fxGroups.values()].flatMap(({ positive, negative }) =>
    pairFxExchangeCandidates(positive, negative),
  );

  return [...explicitPairs, ...exactPairs, ...feePairs, ...fxPairs];
}

/**
 * Fallback for single-sided own-account transfers (for example when the
 * counterpart account only has balance snapshots or posts on another day):
 * matches deposit transfer transactions whose description/counterparty carries
 * a masked last-4 account suffix belonging to another connected deposit account
 * of the same currency.
 */
export function findOwnAccountMaskedTransferIds(
  transactions: TransferMatchTransaction[],
  ownAccounts: OwnDepositAccount[],
): Set<string> {
  const accountsByCurrencyLast4 = new Map<string, Set<string>>();
  for (const account of ownAccounts) {
    if (!OWN_DEPOSIT_ACCOUNT_TYPES.has(account.accountType ?? "")) continue;
    const last4 = normalizeAccountLast4(account.accountLast4);
    const currency = account.currency.trim().toUpperCase();
    if (!last4 || !currency) continue;
    const key = `${currency}\u0000${last4}`;
    const ids = accountsByCurrencyLast4.get(key) ?? new Set<string>();
    ids.add(account.id);
    accountsByCurrencyLast4.set(key, ids);
  }

  const matched = new Set<string>();
  if (accountsByCurrencyLast4.size === 0) return matched;

  for (const transaction of transactions) {
    if (transaction.status !== "posted") continue;
    if (
      transaction.accountType === "credit" ||
      transaction.accountType === "time_deposit" ||
      transaction.accountType === "loan" ||
      transaction.accountType === "stored_value"
    )
      continue;
    if (!Number.isFinite(transaction.amount) || transaction.amount === 0)
      continue;

    const currency = transaction.currency.trim().toUpperCase();
    if (!currency) continue;

    const text = transactionText(transaction);
    if (
      !TRANSFER_TEXT_PATTERN.test(text) ||
      SINGLE_SIDE_EXCLUDE_PATTERN.test(text)
    )
      continue;

    const ownLast4 = normalizeAccountLast4(transaction.accountLast4);
    for (const last4 of extractMaskedAccountLast4s(text)) {
      if (ownLast4 && last4 === ownLast4) continue;
      const accountIds = accountsByCurrencyLast4.get(
        `${currency}\u0000${last4}`,
      );
      if (!accountIds) continue;
      if ([...accountIds].some((id) => id !== transaction.accountId)) {
        matched.add(transaction.id);
        break;
      }
    }
  }

  return matched;
}

/**
 * Checks whether two posted transactions can form a TWD transfer pair with a
 * fee difference (used by both candidate loading and fee-based pairing).
 */
export function isFeeTransferAmountCompatible(
  left: Pick<
    TransferMatchTransaction,
    "accountId" | "accountType" | "amount" | "currency"
  >,
  right: Pick<
    TransferMatchTransaction,
    "accountId" | "accountType" | "amount" | "currency"
  >,
) {
  if (left.accountId === right.accountId) return false;
  if (
    left.accountType === "credit" ||
    left.accountType === "time_deposit" ||
    right.accountType === "credit" ||
    right.accountType === "time_deposit"
  )
    return false;
  const currency = left.currency.trim().toUpperCase();
  if (currency !== "TWD" || currency !== right.currency.trim().toUpperCase())
    return false;
  if (
    !Number.isFinite(left.amount) ||
    !Number.isFinite(right.amount) ||
    left.amount === 0 ||
    right.amount === 0 ||
    left.amount > 0 === right.amount > 0
  )
    return false;
  const positiveAmount = left.amount > 0 ? left.amount : right.amount;
  const negativeAmount = left.amount < 0 ? left.amount : right.amount;
  const fee = roundMoney(-negativeAmount - positiveAmount);
  return (
    fee > 0 && fee < positiveAmount && fee <= MAX_TWD_TRANSFER_FEE_WITH_LAST4
  );
}

/**
 * Checks whether two posted transactions can form a same-bank cross-currency
 * FX exchange pair (for example TWD <-> USD on the same bank connector).
 */
export function isFxExchangeCandidatePair(
  left: Pick<
    TransferMatchTransaction,
    "connectorId" | "accountId" | "accountType" | "amount" | "currency"
  >,
  right: Pick<
    TransferMatchTransaction,
    "connectorId" | "accountId" | "accountType" | "amount" | "currency"
  >,
) {
  if (!left.connectorId || left.connectorId !== right.connectorId) return false;
  if (left.accountId === right.accountId) return false;
  if (
    isNonFxAccountType(left.accountType) ||
    isNonFxAccountType(right.accountType)
  )
    return false;
  const leftCurrency = left.currency.trim().toUpperCase();
  const rightCurrency = right.currency.trim().toUpperCase();
  if (!leftCurrency || !rightCurrency || leftCurrency === rightCurrency)
    return false;
  return (
    Number.isFinite(left.amount) &&
    Number.isFinite(right.amount) &&
    left.amount !== 0 &&
    right.amount !== 0 &&
    left.amount > 0 !== right.amount > 0
  );
}

function isNonFxAccountType(accountType?: string | null) {
  return (
    accountType === "credit" ||
    accountType === "time_deposit" ||
    accountType === "loan" ||
    accountType === "stored_value"
  );
}

export function getAutomaticTransferDay(
  transaction: Pick<TransferMatchTransaction, "authorizedAt" | "postedDate">,
) {
  const { authorizedAt, postedDate } = transaction;
  if (authorizedAt && /(?:Z|[+-]\d{2}:\d{2})$/.test(authorizedAt)) {
    const parsed = Date.parse(authorizedAt);
    if (Number.isFinite(parsed))
      return new Date(parsed + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  return storedFinancialDay(authorizedAt ?? postedDate);
}

export function findAutomaticTransferTransactionIds(
  transactions: TransferMatchTransaction[],
): Set<string> {
  const pairs = findAutomaticTransferPairs(transactions);
  return new Set(
    pairs.flatMap(([positiveId, negativeId]) => [positiveId, negativeId]),
  );
}

export function findAutomaticCreditOffsetTransactionIds(
  transactions: TransferMatchTransaction[],
): Set<string> {
  const pairs = findAutomaticCreditOffsetPairs(transactions);
  return new Set(
    pairs.flatMap(([positiveId, negativeId]) => [positiveId, negativeId]),
  );
}

/**
 * Finds same-card annual-fee reversals. These are not account transfers, but
 * they are a deliberate same-day, same-amount offset that should not affect
 * cash-flow calculations.
 */
export function findAutomaticCreditOffsetPairs(
  transactions: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  const groups = new Map<string, TransferCandidateGroup>();

  for (const transaction of transactions) {
    if (
      transaction.status !== "posted" ||
      transaction.accountType !== "credit" ||
      !Number.isFinite(transaction.amount) ||
      transaction.amount === 0
    )
      continue;

    const day = getAutomaticTransferDay(transaction);
    if (!day) continue;

    const text = creditTransactionText(transaction);
    const isReduction = CREDIT_FEE_REDUCTION_PATTERN.test(text);
    if (!text.includes("年費") || transaction.amount > 0 !== isReduction)
      continue;

    const key = [
      transaction.accountId,
      day,
      transaction.currency.trim().toUpperCase(),
      Math.abs(transaction.amount),
    ].join("\u0000");
    const group = groups.get(key) ?? { positive: [], negative: [] };
    if (transaction.amount > 0) group.positive.push(transaction);
    else group.negative.push(transaction);
    groups.set(key, group);
  }

  return [...groups.values()].flatMap(({ positive, negative }) =>
    pairStableCandidates(positive, negative),
  );
}

function storedFinancialDay(value?: string | null) {
  if (!value) return undefined;

  const dateOnly = value.trim().match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  // Date-only authorizations and legacy posting dates retain their calendar day.
  if (dateOnly) return dateOnly;

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;

  return parsed.toISOString().slice(0, 10);
}

function pairCrossAccountCandidates(
  positive: TransferMatchTransaction[],
  negative: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  const orderedPositive = [...positive].sort(compareTransferCandidates);
  const orderedNegative = [...negative].sort(compareTransferCandidates);
  const matchedNegative = new Map<number, number>();

  for (
    let positiveIndex = 0;
    positiveIndex < orderedPositive.length;
    positiveIndex++
  ) {
    matchPositive(
      positiveIndex,
      new Set<number>(),
      orderedPositive,
      orderedNegative,
      matchedNegative,
    );
  }

  return [...matchedNegative.entries()]
    .sort(([, leftPositive], [, rightPositive]) => leftPositive - rightPositive)
    .map(([negativeIndex, positiveIndex]) => [
      orderedPositive[positiveIndex].id,
      orderedNegative[negativeIndex].id,
    ]);
}

function pairStableCandidates(
  positive: TransferMatchTransaction[],
  negative: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  const orderedPositive = [...positive].sort(compareTransferCandidates);
  const orderedNegative = [...negative].sort(compareTransferCandidates);
  const pairCount = Math.min(orderedPositive.length, orderedNegative.length);

  return Array.from({ length: pairCount }, (_, index) => [
    orderedPositive[index].id,
    orderedNegative[index].id,
  ]);
}

function matchPositive(
  positiveIndex: number,
  visitedNegative: Set<number>,
  positive: TransferMatchTransaction[],
  negative: TransferMatchTransaction[],
  matchedNegative: Map<number, number>,
): boolean {
  for (
    let negativeIndex = 0;
    negativeIndex < negative.length;
    negativeIndex++
  ) {
    const candidate = negative[negativeIndex];
    if (
      visitedNegative.has(negativeIndex) ||
      positive[positiveIndex].accountId === candidate.accountId
    )
      continue;

    visitedNegative.add(negativeIndex);
    const previousPositive = matchedNegative.get(negativeIndex);
    if (
      previousPositive === undefined ||
      matchPositive(
        previousPositive,
        visitedNegative,
        positive,
        negative,
        matchedNegative,
      )
    ) {
      matchedNegative.set(negativeIndex, positiveIndex);
      return true;
    }
  }
  return false;
}

function compareTransferCandidates(
  left: TransferMatchTransaction,
  right: TransferMatchTransaction,
) {
  return left.id.localeCompare(right.id);
}

function creditTransactionText(transaction: TransferMatchTransaction) {
  return `${transaction.description ?? ""} ${transaction.counterparty ?? ""}`
    .normalize("NFKC")
    .replace(/\s+/gu, "");
}

function transactionText(
  transaction: Pick<TransferMatchTransaction, "description" | "counterparty">,
) {
  return `${transaction.description ?? ""} ${transaction.counterparty ?? ""}`.normalize(
    "NFKC",
  );
}

function normalizeAccountLast4(value?: string | null) {
  const trimmed = value?.trim();
  return trimmed && /^\d{4}$/.test(trimmed) ? trimmed : null;
}

function extractMaskedAccountLast4s(text: string) {
  const found = new Set<string>();
  for (const match of text.matchAll(MASKED_ACCOUNT_LAST4_PATTERN)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}

function hasCounterpartyMaskedLast4(
  source: TransferMatchTransaction,
  target: TransferMatchTransaction,
) {
  const targetLast4 = normalizeAccountLast4(target.accountLast4);
  if (!targetLast4) return false;
  const sourceOwnLast4 = normalizeAccountLast4(source.accountLast4);
  if (sourceOwnLast4 && sourceOwnLast4 === targetLast4) return false;
  return extractMaskedAccountLast4s(transactionText(source)).includes(
    targetLast4,
  );
}

function isFeeOnlyText(text: string) {
  return FEE_ONLY_TEXT_PATTERN.test(text) && !text.includes("含手續費");
}

function isTransferLegText(text: string) {
  return TRANSFER_TEXT_PATTERN.test(text) && !isFeeOnlyText(text);
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function pairFeeTransferCandidates(
  positive: TransferMatchTransaction[],
  negative: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  if (positive.length === 0 || negative.length === 0) return [];

  const positiveTexts = new Map(
    positive.map((item) => [item.id, transactionText(item)]),
  );
  const negativeTexts = new Map(
    negative.map((item) => [item.id, transactionText(item)]),
  );

  type CandidateEdge = {
    positiveId: string;
    negativeId: string;
    matchedLast4: boolean;
    fee: number;
  };
  const edges: CandidateEdge[] = [];

  for (const pos of positive) {
    const posText = positiveTexts.get(pos.id) ?? "";
    if (isFeeOnlyText(posText)) continue;
    for (const neg of negative) {
      if (pos.accountId === neg.accountId) continue;
      const negText = negativeTexts.get(neg.id) ?? "";
      if (isFeeOnlyText(negText)) continue;

      const fee = roundMoney(-neg.amount - pos.amount);
      if (fee <= 0 || fee >= pos.amount) continue;

      const matchedLast4 =
        hasCounterpartyMaskedLast4(neg, pos) ||
        hasCounterpartyMaskedLast4(pos, neg);
      if (matchedLast4) {
        if (fee > MAX_TWD_TRANSFER_FEE_WITH_LAST4) continue;
      } else {
        if (fee > MAX_TWD_TRANSFER_FEE) continue;
        if (!isTransferLegText(posText) || !isTransferLegText(negText))
          continue;
      }

      edges.push({
        positiveId: pos.id,
        negativeId: neg.id,
        matchedLast4,
        fee,
      });
    }
  }

  edges.sort((left, right) => {
    if (left.matchedLast4 !== right.matchedLast4)
      return left.matchedLast4 ? -1 : 1;
    if (left.fee !== right.fee) return left.fee - right.fee;
    const posCompare = left.positiveId.localeCompare(right.positiveId);
    if (posCompare !== 0) return posCompare;
    return left.negativeId.localeCompare(right.negativeId);
  });

  const usedPositive = new Set<string>();
  const usedNegative = new Set<string>();
  const pairs: Array<readonly [string, string]> = [];
  for (const edge of edges) {
    if (usedPositive.has(edge.positiveId) || usedNegative.has(edge.negativeId))
      continue;
    usedPositive.add(edge.positiveId);
    usedNegative.add(edge.negativeId);
    pairs.push([edge.positiveId, edge.negativeId]);
  }
  return pairs;
}

function parsePreciseTimestampMs(authorizedAt?: string | null) {
  if (!authorizedAt) return undefined;
  const trimmed = authorizedAt.trim();
  const match = trimmed.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})?$/,
  );
  if (!match) return undefined;
  const iso = `${match[1]}T${match[2]}${match[3] ?? "+08:00"}`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isFxSupportingText(text: string) {
  return (
    FX_EXCHANGE_TEXT_PATTERN.test(text) ||
    FX_SUPPORTING_TEXT_PATTERN.test(text) ||
    TRANSFER_TEXT_PATTERN.test(text)
  );
}

function pairFxExchangeCandidates(
  positive: TransferMatchTransaction[],
  negative: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  if (positive.length === 0 || negative.length === 0) return [];

  const positiveTexts = new Map(
    positive.map((item) => [item.id, transactionText(item)]),
  );
  const negativeTexts = new Map(
    negative.map((item) => [item.id, transactionText(item)]),
  );
  const positiveTimes = new Map(
    positive.map((item) => [
      item.id,
      parsePreciseTimestampMs(item.authorizedAt),
    ]),
  );
  const negativeTimes = new Map(
    negative.map((item) => [
      item.id,
      parsePreciseTimestampMs(item.authorizedAt),
    ]),
  );

  type FxCandidateEdge = {
    positiveId: string;
    negativeId: string;
    sameMinute: boolean;
    bothFxText: boolean;
    timeDiffMs: number;
  };
  const edges: FxCandidateEdge[] = [];

  for (const pos of positive) {
    const posText = positiveTexts.get(pos.id) ?? "";
    if (FX_EXCLUDE_TEXT_PATTERN.test(posText)) continue;
    const posCurrency = pos.currency.trim().toUpperCase();
    const posFx = FX_EXCHANGE_TEXT_PATTERN.test(posText);
    const posTime = positiveTimes.get(pos.id);

    for (const neg of negative) {
      if (pos.accountId === neg.accountId) continue;
      if (posCurrency === neg.currency.trim().toUpperCase()) continue;
      const negText = negativeTexts.get(neg.id) ?? "";
      if (FX_EXCLUDE_TEXT_PATTERN.test(negText)) continue;

      const negFx = FX_EXCHANGE_TEXT_PATTERN.test(negText);
      const negTime = negativeTimes.get(neg.id);
      const timeDiffMs =
        posTime !== undefined && negTime !== undefined
          ? Math.abs(posTime - negTime)
          : Number.POSITIVE_INFINITY;
      const sameMinute = timeDiffMs <= FX_SAME_MINUTE_WINDOW_MS;
      const bothFxText = posFx && negFx;
      const supportedFxText =
        bothFxText ||
        (posFx && isFxSupportingText(negText)) ||
        (negFx && isFxSupportingText(posText));

      if (!sameMinute && !supportedFxText) continue;

      edges.push({
        positiveId: pos.id,
        negativeId: neg.id,
        sameMinute,
        bothFxText,
        timeDiffMs,
      });
    }
  }

  edges.sort((left, right) => {
    if (left.sameMinute !== right.sameMinute) return left.sameMinute ? -1 : 1;
    if (left.bothFxText !== right.bothFxText) return left.bothFxText ? -1 : 1;
    if (left.timeDiffMs !== right.timeDiffMs)
      return left.timeDiffMs - right.timeDiffMs;
    const posCompare = left.positiveId.localeCompare(right.positiveId);
    if (posCompare !== 0) return posCompare;
    return left.negativeId.localeCompare(right.negativeId);
  });

  const usedPositive = new Set<string>();
  const usedNegative = new Set<string>();
  const pairs: Array<readonly [string, string]> = [];
  for (const edge of edges) {
    if (usedPositive.has(edge.positiveId) || usedNegative.has(edge.negativeId))
      continue;
    usedPositive.add(edge.positiveId);
    usedNegative.add(edge.negativeId);
    pairs.push([edge.positiveId, edge.negativeId]);
  }
  return pairs;
}
