export type TransferMatchTransaction = {
  id: string;
  connectorId?: string | null;
  transferPeerId?: string | null;
  accountId: string;
  accountLast4?: string | null;
  bankCode?: string | null;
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
  bankCode?: string | null;
  currency: string;
};

/** 摘要中遮罩帳號指向的帳戶；銀行代碼只在緊貼帳號前時才取得。 */
type MaskedAccountRef = { bankCode: string | null; last4: string };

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

const SINGLE_SIDE_EXCLUDE_PATTERN = /(?:手續費|服務費|匯費|信用卡|卡費|還款)/u;

const FEE_ONLY_TEXT_PATTERN = /(?:手續費|服務費|匯費)/u;

/** 轉帳金額內含手續費的合併扣款，不視為獨立的手續費列。 */
const FEE_INCLUDED_TEXT_PATTERN = /含(?:手續費|匯費)/u;

const FX_EXCHANGE_TEXT_PATTERN =
  /(?:換匯|結購|結售|買匯|賣匯|外幣買賣|外匯買賣|匯兌|\bfx\s?exchange\b|\bcurrency\s?exchange\b)/iu;

const FX_SUPPORTING_TEXT_PATTERN =
  /(?:外幣|外匯|美金|美元|日幣|日圓|歐元|港幣|澳幣|英鎊|人民幣|加幣|瑞郎|新幣|\b(?:usd|jpy|eur|hkd|aud|gbp|cny|cad|chf|sgd|twd)\b)/iu;

const FX_EXCLUDE_TEXT_PATTERN =
  /(?:手續費|服務費|匯費|利息|股息|股利|配息|薪資|獎金|卡費|信用卡|還款)/u;

/** 同銀行跨幣別即時換匯容許的交易時間差（60 秒）。 */
const FX_SAME_MINUTE_WINDOW_MS = 60_000;

/** 遮罩帳號末四碼，可帶緊貼在前的 3 碼銀行代碼（例如 `822-****1234`）。 */
const MASKED_ACCOUNT_PATTERN =
  /(?:(?<!\d)(\d{3})[\s\-－:：/)）]*)?(?:[*•●]{3,}|[xX]{3,})(\d{4})(?!\d)/gu;

/**
 * Finds deterministic pairs of posted transactions that may represent a
 * transfer between two accounts. A pair must share the stored financial date
 * (using authorizedAt before postedDate, matching the date shown in Activity)
 * and currency while having opposite signs and different accounts. The accounts
 * may belong to the same bank. Credit-account transactions are ignored because
 * their signed entries commonly represent card payments or refunds rather than
 * account-to-account transfers.
 *
 * No stage pairs two transactions when either description's masked account
 * points to an account other than the counterpart.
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
  const accountsByCurrencyLast4 = new Map<string, OwnDepositAccount[]>();
  for (const account of ownAccounts) {
    if (!OWN_DEPOSIT_ACCOUNT_TYPES.has(account.accountType ?? "")) continue;
    const last4 = normalizeAccountLast4(account.accountLast4);
    const currency = account.currency.trim().toUpperCase();
    if (!last4 || !currency) continue;
    const key = `${currency}\u0000${last4}`;
    accountsByCurrencyLast4.set(key, [
      ...(accountsByCurrencyLast4.get(key) ?? []),
      account,
    ]);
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

    const isOwnTransfer = counterpartyAccountRefs(transaction).some((ref) =>
      (accountsByCurrencyLast4.get(`${currency}\u0000${ref.last4}`) ?? []).some(
        (account) =>
          account.id !== transaction.accountId && refersToAccount(ref, account),
      ),
    );
    if (isOwnTransfer) matched.add(transaction.id);
  }

  return matched;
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

/**
 * 同額候選先依摘要遮罩帳號證據與時間差貪婪配對，再以增廣路徑補足最大配對數，
 * 避免同日同額多筆時由 id 順序決定、讓換匯扣款搶走真正互轉的那筆。
 * 任一邊摘要的遮罩帳號指向對方以外的帳戶時，代表錢轉往別處，不列為候選。
 */
function pairCrossAccountCandidates(
  positive: TransferMatchTransaction[],
  negative: TransferMatchTransaction[],
): Array<readonly [string, string]> {
  const orderedPositive = [...positive].sort(compareTransferCandidates);
  const orderedNegative = [...negative].sort(compareTransferCandidates);
  const edges = orderedPositive
    .flatMap((pos, positiveIndex) =>
      orderedNegative.flatMap((neg, negativeIndex) =>
        pos.accountId === neg.accountId || hasCounterpartyConflict(pos, neg)
          ? []
          : [
              {
                positiveIndex,
                negativeIndex,
                evidenceRank: exactPairEvidenceRank(pos, neg),
                timeDiffMs: transactionTimeDiffMs(pos, neg),
              },
            ],
      ),
    )
    .sort(
      (left, right) =>
        left.evidenceRank - right.evidenceRank ||
        (left.timeDiffMs !== right.timeDiffMs
          ? left.timeDiffMs - right.timeDiffMs
          : 0) ||
        left.positiveIndex - right.positiveIndex ||
        left.negativeIndex - right.negativeIndex,
    );
  const candidates = orderedPositive.map((): number[] => []);
  for (const edge of edges)
    candidates[edge.positiveIndex].push(edge.negativeIndex);

  const matchedNegative = new Map<number, number>();
  const matchedPositive = new Set<number>();
  for (const { positiveIndex, negativeIndex } of edges) {
    if (
      matchedPositive.has(positiveIndex) ||
      matchedNegative.has(negativeIndex)
    )
      continue;
    matchedNegative.set(negativeIndex, positiveIndex);
    matchedPositive.add(positiveIndex);
  }
  for (
    let positiveIndex = 0;
    positiveIndex < orderedPositive.length;
    positiveIndex++
  ) {
    if (matchedPositive.has(positiveIndex)) continue;
    matchPositive(
      positiveIndex,
      new Set<number>(),
      candidates,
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
  candidates: number[][],
  matchedNegative: Map<number, number>,
): boolean {
  for (const negativeIndex of candidates[positiveIndex]) {
    if (visitedNegative.has(negativeIndex)) continue;

    visitedNegative.add(negativeIndex);
    const previousPositive = matchedNegative.get(negativeIndex);
    if (
      previousPositive === undefined ||
      matchPositive(
        previousPositive,
        visitedNegative,
        candidates,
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

/** 摘要中指向其他帳戶的遮罩帳號；與本帳戶末四碼相同的不算。 */
function counterpartyAccountRefs(
  transaction: Pick<
    TransferMatchTransaction,
    "description" | "counterparty" | "accountLast4"
  >,
): MaskedAccountRef[] {
  const ownLast4 = normalizeAccountLast4(transaction.accountLast4);
  const refs = new Map<string, MaskedAccountRef>();
  for (const match of transactionText(transaction).matchAll(
    MASKED_ACCOUNT_PATTERN,
  )) {
    const last4 = match[2];
    if (!last4 || last4 === ownLast4) continue;
    const bankCode = match[1] ?? null;
    refs.set(`${bankCode ?? ""}\u0000${last4}`, { bankCode, last4 });
  }
  return [...refs.values()];
}

/** 末四碼相同；摘要與帳戶都有銀行代碼時，代碼也必須相同。 */
function refersToAccount(
  ref: MaskedAccountRef,
  account: Pick<OwnDepositAccount, "accountLast4" | "bankCode">,
) {
  if (ref.last4 !== normalizeAccountLast4(account.accountLast4)) return false;
  const bankCode = account.bankCode?.trim();
  return !ref.bankCode || !bankCode || ref.bankCode === bankCode;
}

/**
 * `matched`：摘要的遮罩帳號指向對方帳戶。`conflict`：摘要有遮罩帳號，
 * 但都不是對方帳戶，代表錢轉往別處，不得再用無末四碼的條件配對。
 */
function counterpartyEvidence(
  source: TransferMatchTransaction,
  target: TransferMatchTransaction,
): "none" | "matched" | "conflict" {
  const refs = counterpartyAccountRefs(source);
  if (refs.length === 0 || !normalizeAccountLast4(target.accountLast4))
    return "none";
  return refs.some((ref) => refersToAccount(ref, target))
    ? "matched"
    : "conflict";
}

function hasCounterpartyConflict(
  left: TransferMatchTransaction,
  right: TransferMatchTransaction,
) {
  return (
    counterpartyEvidence(left, right) === "conflict" ||
    counterpartyEvidence(right, left) === "conflict"
  );
}

/** 0：雙邊摘要都指向對方；1：一邊指向；2：無遮罩帳號證據。衝突組合由呼叫端先排除。 */
function exactPairEvidenceRank(
  positive: TransferMatchTransaction,
  negative: TransferMatchTransaction,
) {
  return (
    2 -
    [
      counterpartyEvidence(positive, negative),
      counterpartyEvidence(negative, positive),
    ].filter((evidence) => evidence === "matched").length
  );
}

function transactionTimeDiffMs(
  left: TransferMatchTransaction,
  right: TransferMatchTransaction,
) {
  const leftTime = parsePreciseTimestampMs(left.authorizedAt);
  const rightTime = parsePreciseTimestampMs(right.authorizedAt);
  return leftTime !== undefined && rightTime !== undefined
    ? Math.abs(leftTime - rightTime)
    : Number.POSITIVE_INFINITY;
}

function isFeeOnlyText(text: string) {
  return (
    FEE_ONLY_TEXT_PATTERN.test(text) && !FEE_INCLUDED_TEXT_PATTERN.test(text)
  );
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

      const evidence = [
        counterpartyEvidence(neg, pos),
        counterpartyEvidence(pos, neg),
      ];
      if (evidence.includes("conflict")) continue;
      const matchedLast4 = evidence.includes("matched");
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
      // 摘要的遮罩帳號指向對方以外的帳戶（例如轉給他人），不是這筆換匯的另一端。
      if (hasCounterpartyConflict(pos, neg)) continue;

      const negFx = FX_EXCHANGE_TEXT_PATTERN.test(negText);
      const negTime = negativeTimes.get(neg.id);
      const timeDiffMs =
        posTime !== undefined && negTime !== undefined
          ? Math.abs(posTime - negTime)
          : Number.POSITIVE_INFINITY;
      // 時間接近之外，兩邊都要有外幣或轉帳語意，避免一般收支只憑時間被配對。
      const sameMinute =
        timeDiffMs <= FX_SAME_MINUTE_WINDOW_MS &&
        isFxSupportingText(posText) &&
        isFxSupportingText(negText);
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
