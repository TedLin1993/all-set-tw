import {
  getAutomaticTransferDay,
  type TransferMatchTransaction,
} from "./transfer-matching";
import { canPayFrom } from "./payment-accounts";
import { TAIWAN_BANK_NAMES } from "../../sources/taiwan-banks";

/** 存款扣款到信用卡端入帳之間容許的天數差（扣款日可早於入帳日最多 5 天，或晚 1 天）。 */
export const CARD_PAYMENT_POST_LAG_DAYS = 5;
export const CARD_PAYMENT_EARLY_RECEIPT_DAYS = 1;

/** 帳單繳款窗口：結帳日（缺省時繳款截止日前 25 天）至繳款截止日後 7 天。 */
export const BILL_PAYMENT_BEFORE_DUE_DAYS = 25;
export const BILL_PAYMENT_AFTER_DUE_DAYS = 7;
export const BILL_PAYMENT_AFTER_CLOSING_FALLBACK_DAYS = 35;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 台灣各銀行在存款摘要中常見的簡稱，對應金融機構代碼（用於卡費規則與跨行帳單比對）。 */
const BANK_CODE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "004": ["台銀", "台灣銀行"],
  "005": ["土銀", "土地銀行"],
  "006": ["合庫", "合作金庫"],
  "007": ["一銀", "第一銀", "第一銀行", "第一商銀"],
  "008": ["華南", "華銀"],
  "009": ["彰銀", "彰化銀行"],
  "011": ["上海銀", "上海商銀", "上海銀行"],
  "012": ["富邦", "台北富邦", "北富銀"],
  "013": ["國泰", "國泰世華", "世華"],
  "016": ["高雄銀", "高雄銀行"],
  "017": ["兆豐"],
  "021": ["花旗"],
  "048": ["王道"],
  "050": ["台企銀", "台灣企銀", "台灣中小企銀"],
  "052": ["渣打"],
  "053": ["台中銀", "台中銀行"],
  "054": ["京城"],
  "081": ["匯豐"],
  "101": ["瑞興"],
  "102": ["華泰"],
  "103": ["新光"],
  "108": ["陽信"],
  "118": ["板信"],
  "147": ["三信"],
  "700": ["郵局", "中華郵政"],
  "803": ["聯邦"],
  "805": ["遠東", "遠銀", "遠東商銀"],
  "806": ["元大"],
  "807": ["永豐"],
  "808": ["玉山"],
  "809": ["凱基"],
  "810": ["星展"],
  "812": ["台新"],
  "815": ["日盛"],
  "816": ["安泰"],
  "822": ["中信", "中國信託"],
  "823": ["將來"],
  "824": ["連線", "linebank"],
  "826": ["樂天"],
};

const CONNECTOR_BANK_CODES: Readonly<Record<string, string>> = {
  cathaybk: "013",
  chb: "009",
  ctbc: "822",
  esun: "808",
  feib: "805",
  firstbank: "007",
  fubon: "012",
  hncb: "008",
  kgibank: "809",
  megabank: "017",
  nextbank: "823",
  obank: "048",
  rakuten: "826",
  sinopac: "807",
  skbank: "103",
  taishin: "812",
  ubot: "803",
};

const EXTRA_CARD_ISSUER_ALIASES = ["美國運通", "amex"] as const;

const ALL_BANK_ALIAS_ALTERNATION = [
  ...new Set([
    ...Object.values(BANK_CODE_ALIASES).flat(),
    ...EXTRA_CARD_ISSUER_ALIASES,
  ]),
]
  .sort((left, right) => right.length - left.length)
  .join("|");

/** 明確非信用卡繳款的卡片／費用／儲值字樣，避免把年費、管理費、金融卡消費或儲值誤判為繳卡費。 */
const DEPOSIT_CARD_PAYMENT_GUARD_PATTERN =
  /(?:年費|管理費|製卡費|掛失|補發|手續費|服務費|匯費|利息|回饋|折抵|退款|退貨|儲值|加值|提領|悠遊卡|一卡通|愛金卡|金融卡|簽帳卡|提款卡|現金卡|儲值卡|禮品卡|點數卡|會員卡|晶片卡|\b(?:icash|ipass|easycard|debit\s*card|atm\s*card)\b)/iu;

/** 明確的通用信用卡繳費字樣（不需搭配銀行名）。 */
const DEPOSIT_GENERAL_CARD_PAYMENT_PATTERN =
  /(?:卡費|卡款|繳卡|刷卡費|代扣卡|自扣卡|信用卡(?:款|費|繳|扣|還|自扣|代扣|帳單)|(?:繳|代扣|扣繳|自扣|還)信用卡|\b(?:credit\s*card|card)\s*(?:pay(?:ment)?|bill|repay(?:ment)?|auto\s*pay)\b|\b(?:pay|repay)\s*(?:credit\s*)?card\b)/iu;

/** 銀行簡稱／名稱接「卡／卡款／卡費／信卡」，例如「中信卡」「一銀卡款」「富邦卡費」。 */
const DEPOSIT_BANK_CARD_PAYMENT_PATTERN = new RegExp(
  `(?:${ALL_BANK_ALIAS_ALTERNATION})(?:商業)?(?:銀行)?(?:信用|信)?卡(?:費|款|繳款?|扣款?|代扣|自扣|帳單?)?(?:$|[\\s\\-－·•:：/()（）\\d])`,
  "iu",
);

/** 信用卡端正向「繳款入帳」排除字樣（回饋、折抵、退費、年費減免不是繳款）。 */
const CARD_PAYMENT_RECEIVED_EXCLUDE_PATTERN =
  /(?:回饋|折抵|折讓|紅利|點數|退費|退款|退貨|年費|減免|\b(?:refund|cash\s*back|reward)\b)/iu;

/** 信用卡端正向「繳款入帳」關鍵字。 */
const CARD_PAYMENT_RECEIVED_PATTERN =
  /(?:繳款入帳|自扣已入帳|自動轉帳扣繳|自動扣繳|轉帳繳款|網銀繳款|跨行繳款|全國繳費網?繳款|感謝您?繳款|他行匯入繳款|他行繳款|繳款|還款|扣繳|自扣|\b(?:payment\s+received|auto\s*pay|card\s*payment)\b)/iu;

/** 啟發式帳單／卡端配對的排除字樣：提款、金融卡、電支儲值、費用、貸款、交割、稅費與保費。 */
const CARD_PAYMENT_HEURISTIC_EXCLUDE_PATTERN =
  /(?:atm\s*(?:提款|領款|取款)|跨行提款|現金提款|無卡提款|提領現金|金融卡|簽帳卡|提款卡|現金卡|儲值卡|禮品卡|點數卡|會員卡|晶片卡|(?:一卡通|ipass|全支付|街口|悠遊付|icash\s?pay|line\s?pay\s?money).*(?:儲值|加值|提領)|(?:儲值|加值|提領).*(?:一卡通|ipass|全支付|街口|悠遊付|icash\s?pay|line\s?pay\s?money)|手續費|服務費|管理費|製卡費|掛失|補發|匯費|利息|股息|股利|配息|薪資|獎金|年費|房貸|信貸|車貸|貸款|學貸|交割|股票款|定期定額|申購|保費|保險|所得稅|牌照稅|房屋稅|地價稅)/iu;

/** 轉帳／繳費／代扣管道語意，用於有防護的最低應繳、分次加總與跨行備援。 */
const CARD_PAYMENT_CHANNEL_PATTERN =
  /(?:轉帳|轉出|跨轉|跨行|網際轉|網銀|行動轉|全國繳費|ebill|ach|票據|票交|代扣|自扣|自動扣繳|扣繳|繳費|繳款|還款|卡款|卡費|transfer|remit|autopay|bill)/iu;

const NON_DEPOSIT_ACCOUNT_TYPES = new Set([
  "credit",
  "loan",
  "time_deposit",
  "stored_value",
]);

export type CardPaymentAccount = {
  id: string;
  connectorId: string;
  institutionName?: string | null;
  accountType: string | null;
  currency: string;
  bankCode?: string | null;
  accountLast4?: string | null;
};

export type CardPaymentBill = {
  id: string;
  accountId: string;
  billingPeriod: string;
  statementAmount: number | null;
  minimumPayment: number | null;
  paidAmount: number | null;
  isPaid: number | null;
  paymentDueDate: string | null;
  statementClosingDate: string | null;
  currency: string;
};

export type CardPaymentMatchInput = {
  /** 可參與配對的存款負數交易（已排除覆寫、使用者規則、手動計入與既有互轉）。 */
  depositOutflows: TransferMatchTransaction[];
  /** 信用卡端正向已入帳交易，用於雙向配對。 */
  cardPaymentReceipts: TransferMatchTransaction[];
  /** 與可視交易日期重疊的信用卡帳單。 */
  bills: CardPaymentBill[];
  /** 所有啟用中的帳戶，用於幣別與發卡行資訊查詢。 */
  accounts: CardPaymentAccount[];
  /** 信用卡帳戶 ID → 已解析的扣款帳戶 ID（由 resolvePaymentAccounts 產生）。 */
  paymentAccountByCardId: ReadonlyMap<string, string | null>;
};

function normalizeText(
  description?: string | null,
  counterparty?: string | null,
) {
  return `${description ?? ""} ${counterparty ?? ""}`
    .normalize("NFKC")
    .replace(/臺/gu, "台")
    .trim();
}

export function isDepositAccountType(accountType?: string | null) {
  return !NON_DEPOSIT_ACCOUNT_TYPES.has(accountType ?? "");
}

/**
 * 判斷存款負數交易的摘要是否明確指向信用卡繳費（含銀行簡稱＋卡，如「中信卡」「一銀卡款」）。
 * 同時阻擋年費、金融卡／悠遊卡消費與儲值等誤判詞。
 */
export function isDepositCardPaymentText(transaction: {
  accountType?: string | null;
  amount?: number;
  description?: string | null;
  counterparty?: string | null;
}) {
  if (!isDepositAccountType(transaction.accountType)) return false;
  if (
    typeof transaction.amount === "number" &&
    Number.isFinite(transaction.amount) &&
    transaction.amount >= 0
  )
    return false;

  const text = normalizeText(transaction.description, transaction.counterparty);
  if (!text) return false;
  if (DEPOSIT_CARD_PAYMENT_GUARD_PATTERN.test(text)) return false;

  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  if (
    DEPOSIT_GENERAL_CARD_PAYMENT_PATTERN.test(text) ||
    ["卡費", "繳卡款", "信用卡款", "繳信用卡"].some((keyword) =>
      compact.includes(keyword),
    ) ||
    (compact.includes("信用卡") &&
      ["繳款", "扣款", "還款", "自扣", "自動扣繳", "代扣", "卡款", "卡費"].some(
        (keyword) => compact.includes(keyword),
      ))
  )
    return true;

  return DEPOSIT_BANK_CARD_PAYMENT_PATTERN.test(text);
}

/** 判斷信用卡端正向交易是否為「繳款入帳」紀錄。 */
export function isCardPaymentReceivedText(transaction: {
  accountType?: string | null;
  amount?: number;
  description?: string | null;
  counterparty?: string | null;
}) {
  if (transaction.accountType !== "credit") return false;
  if (
    typeof transaction.amount === "number" &&
    Number.isFinite(transaction.amount) &&
    transaction.amount <= 0
  )
    return false;

  const text = normalizeText(transaction.description, transaction.counterparty);
  if (!text) return false;
  if (CARD_PAYMENT_RECEIVED_EXCLUDE_PATTERN.test(text)) return false;
  return CARD_PAYMENT_RECEIVED_PATTERN.test(text);
}

export function shiftDay(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function dayDifference(fromDay: string, toDay: string) {
  return (
    (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) /
    DAY_MS
  );
}

function normalizeDateOnly(value?: string | null) {
  const match = value?.trim().match(/^\d{4}-\d{2}-\d{2}/);
  return match?.[0] ?? null;
}

export function billPaymentWindow(bill: CardPaymentBill): {
  from: string;
  to: string;
  anchor: string;
} | null {
  const due = normalizeDateOnly(bill.paymentDueDate);
  const closing = normalizeDateOnly(bill.statementClosingDate);
  if (due) {
    const defaultFrom = shiftDay(due, -BILL_PAYMENT_BEFORE_DUE_DAYS);
    const from = closing && closing < due ? closing : defaultFrom;
    return {
      from,
      to: shiftDay(due, BILL_PAYMENT_AFTER_DUE_DAYS),
      anchor: due,
    };
  }
  if (closing) {
    return {
      from: closing,
      to: shiftDay(closing, BILL_PAYMENT_AFTER_CLOSING_FALLBACK_DAYS),
      anchor: shiftDay(closing, 15),
    };
  }
  return null;
}

function isCommonRoundAmount(absAmount: number) {
  return (
    absAmount === 500 ||
    (absAmount > 0 && absAmount % 1000 === 0 && absAmount <= 20_000)
  );
}

function cardBankAliases(card: CardPaymentAccount | undefined) {
  if (!card)
    return { aliases: [] as string[], bankCode: null as string | null };
  const bankCode =
    card.bankCode?.trim() || CONNECTOR_BANK_CODES[card.connectorId] || null;
  const aliases = new Set<string>();
  if (bankCode) {
    for (const alias of BANK_CODE_ALIASES[bankCode] ?? []) aliases.add(alias);
    const official = TAIWAN_BANK_NAMES[bankCode];
    if (official) {
      aliases.add(official);
      aliases.add(official.replace(/(?:商業)?銀行$/u, ""));
    }
  }
  if (card.institutionName) {
    const normalized = card.institutionName
      .normalize("NFKC")
      .replace(/臺/gu, "台")
      .trim();
    if (normalized.length >= 2) {
      aliases.add(normalized);
      const short = normalized.replace(/(?:商業)?銀行$/u, "");
      if (short.length >= 2) aliases.add(short);
    }
  }
  return { aliases: [...aliases], bankCode };
}

function mentionsCardIssuer(
  text: string,
  card: CardPaymentAccount | undefined,
) {
  if (!text || !card) return false;
  const lower = text.toLowerCase();
  const { aliases, bankCode } = cardBankAliases(card);
  if (aliases.some((alias) => lower.includes(alias.toLowerCase()))) return true;
  if (bankCode && new RegExp(`(?<!\\d)${bankCode}(?!\\d)`).test(text))
    return true;
  return false;
}

function hasCardPaymentSupportingText(
  transaction: TransferMatchTransaction,
  card: CardPaymentAccount | undefined,
) {
  if (isDepositCardPaymentText(transaction)) return true;
  const text = normalizeText(transaction.description, transaction.counterparty);
  if (!text || CARD_PAYMENT_HEURISTIC_EXCLUDE_PATTERN.test(text)) return false;
  return (
    mentionsCardIssuer(text, card) || CARD_PAYMENT_CHANNEL_PATTERN.test(text)
  );
}

function isHeuristicOutflowCandidate(transaction: TransferMatchTransaction) {
  if (transaction.status !== "posted") return false;
  if (!isDepositAccountType(transaction.accountType)) return false;
  if (!Number.isFinite(transaction.amount) || transaction.amount >= 0)
    return false;
  if (!getAutomaticTransferDay(transaction)) return false;
  const text = normalizeText(transaction.description, transaction.counterparty);
  if (text && CARD_PAYMENT_HEURISTIC_EXCLUDE_PATTERN.test(text)) return false;
  return true;
}

/**
 * 找出可視存款負數交易中，可透過結構化訊號確認為「信用卡繳款」的交易 ID：
 * 1. 卡端「繳款入帳」正向交易雙向等額配對（支援部分繳款、分次繳款、跨行繳費與無帳單來源）。
 * 2. 扣款帳戶帳單精準比對（應繳總額／已繳金額），以及有語意防護的分次加總與最低應繳。
 * 3. 未認領帳單的跨行備援比對（需先排除既有互轉與已被扣款帳戶認領的帳單）。
 */
export function findAutomaticCardPaymentTransactionIds(
  input: CardPaymentMatchInput,
): Set<string> {
  const accountsById = new Map(
    input.accounts.map((account) => [account.id, account]),
  );
  const outflows = input.depositOutflows
    .filter(isHeuristicOutflowCandidate)
    .map((tx) => ({
      tx,
      day: getAutomaticTransferDay(tx)!,
      absAmount: Math.abs(tx.amount),
      currency: tx.currency.trim().toUpperCase(),
      text: normalizeText(tx.description, tx.counterparty),
    }));

  const matchedOutflowIds = new Set<string>();
  const claimedBillIds = new Set<string>();
  const matchedReceiptEvents: Array<{
    cardId: string;
    day: string;
    amount: number;
    currency: string;
  }> = [];

  // ── Layer 1: 信用卡端「繳款入帳」正向交易雙向等額配對 ──────────────────
  const receipts = input.cardPaymentReceipts
    .filter(
      (tx) =>
        tx.status === "posted" &&
        isCardPaymentReceivedText(tx) &&
        Number.isFinite(tx.amount) &&
        tx.amount > 0 &&
        Boolean(getAutomaticTransferDay(tx)),
    )
    .map((tx) => ({
      tx,
      day: getAutomaticTransferDay(tx)!,
      amount: tx.amount,
      currency: tx.currency.trim().toUpperCase(),
    }));

  type ReceiptEdge = {
    receiptId: string;
    cardId: string;
    receiptDay: string;
    outflowId: string;
    outflowDay: string;
    amount: number;
    currency: string;
    isPaymentAccount: boolean;
    mentionsIssuer: boolean;
    sameConnector: boolean;
    lagDays: number;
    absLagDays: number;
  };

  const receiptEdges: ReceiptEdge[] = [];
  for (const receipt of receipts) {
    const card = accountsById.get(receipt.tx.accountId);
    const paymentAccountId =
      input.paymentAccountByCardId.get(receipt.tx.accountId) ?? null;

    for (const outflow of outflows) {
      if (outflow.currency !== receipt.currency) continue;
      if (outflow.absAmount !== receipt.amount) continue;
      const lagDays = dayDifference(outflow.day, receipt.day);
      if (
        lagDays < -CARD_PAYMENT_EARLY_RECEIPT_DAYS ||
        lagDays > CARD_PAYMENT_POST_LAG_DAYS
      )
        continue;

      const isPaymentAccount =
        paymentAccountId !== null && outflow.tx.accountId === paymentAccountId;
      const supporting = hasCardPaymentSupportingText(outflow.tx, card);
      if (
        isCommonRoundAmount(outflow.absAmount) &&
        !isPaymentAccount &&
        !supporting
      )
        continue;

      receiptEdges.push({
        receiptId: receipt.tx.id,
        cardId: receipt.tx.accountId,
        receiptDay: receipt.day,
        outflowId: outflow.tx.id,
        outflowDay: outflow.day,
        amount: receipt.amount,
        currency: receipt.currency,
        isPaymentAccount,
        mentionsIssuer:
          isDepositCardPaymentText(outflow.tx) ||
          mentionsCardIssuer(outflow.text, card),
        sameConnector: Boolean(
          card && outflow.tx.connectorId === card.connectorId,
        ),
        lagDays,
        absLagDays: Math.abs(lagDays),
      });
    }
  }

  receiptEdges.sort((left, right) => {
    if (left.isPaymentAccount !== right.isPaymentAccount)
      return left.isPaymentAccount ? -1 : 1;
    if (left.mentionsIssuer !== right.mentionsIssuer)
      return left.mentionsIssuer ? -1 : 1;
    if (left.sameConnector !== right.sameConnector)
      return left.sameConnector ? -1 : 1;
    if (left.absLagDays !== right.absLagDays)
      return left.absLagDays - right.absLagDays;
    // Prefer debit on or before receipt posting day over debit after receipt day.
    const leftNonNeg = left.lagDays >= 0;
    const rightNonNeg = right.lagDays >= 0;
    if (leftNonNeg !== rightNonNeg) return leftNonNeg ? -1 : 1;
    const receiptCmp = left.receiptId.localeCompare(right.receiptId);
    if (receiptCmp !== 0) return receiptCmp;
    return left.outflowId.localeCompare(right.outflowId);
  });

  const usedReceipts = new Set<string>();
  for (const edge of receiptEdges) {
    if (
      usedReceipts.has(edge.receiptId) ||
      matchedOutflowIds.has(edge.outflowId)
    )
      continue;
    usedReceipts.add(edge.receiptId);
    matchedOutflowIds.add(edge.outflowId);
    matchedReceiptEvents.push({
      cardId: edge.cardId,
      day: edge.outflowDay,
      amount: edge.amount,
      currency: edge.currency,
    });
  }

  // 將每筆卡端入帳歸屬到單一最符合的帳單，避免窗口重疊時同一筆入帳同時關閉兩期帳單。
  const preparedBills = input.bills
    .map((bill) => {
      const window = billPaymentWindow(bill);
      if (!window) return null;
      return {
        bill,
        window,
        currency: bill.currency.trim().toUpperCase(),
        card: accountsById.get(bill.accountId),
        paymentAccountId:
          input.paymentAccountByCardId.get(bill.accountId) ?? null,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const attributedUnitsByBill = new Map<string, number>();
  for (const event of matchedReceiptEvents) {
    const eventUnits = toMinorUnits(event.amount);
    const overlapping = preparedBills.filter(
      (entry) =>
        entry.bill.accountId === event.cardId &&
        entry.currency === event.currency &&
        event.day >= entry.window.from &&
        event.day <= entry.window.to,
    );
    if (overlapping.length === 0) continue;

    const scored = overlapping
      .map((entry) => {
        const targets = billExactTargetAmounts(entry.bill).map(toMinorUnits);
        const exactStatement =
          entry.bill.statementAmount !== null &&
          entry.bill.statementAmount > 0 &&
          toMinorUnits(entry.bill.statementAmount) === eventUnits;
        const exactPaid =
          entry.bill.paidAmount !== null &&
          entry.bill.paidAmount > 0 &&
          toMinorUnits(entry.bill.paidAmount) === eventUnits;
        const fitsWithinTarget = targets.some((target) => eventUnits <= target);
        const anchorDiff = Math.abs(
          dayDifference(event.day, entry.window.anchor),
        );
        return {
          billId: entry.bill.id,
          exactStatement,
          exactPaid,
          fitsWithinTarget,
          anchorDiff,
        };
      })
      .sort((left, right) => {
        if (left.exactStatement !== right.exactStatement)
          return left.exactStatement ? -1 : 1;
        if (left.exactPaid !== right.exactPaid) return left.exactPaid ? -1 : 1;
        if (left.fitsWithinTarget !== right.fitsWithinTarget)
          return left.fitsWithinTarget ? -1 : 1;
        if (left.anchorDiff !== right.anchorDiff)
          return left.anchorDiff - right.anchorDiff;
        return left.billId.localeCompare(right.billId);
      });

    const best = scored[0]!;
    const second = scored[1];
    // 兩期帳單條件完全平手（無法判定歸屬）時，不關閉任一期的後續比對。
    const ambiguous =
      second !== undefined &&
      best.exactStatement === second.exactStatement &&
      best.exactPaid === second.exactPaid &&
      best.fitsWithinTarget === second.fitsWithinTarget &&
      best.anchorDiff === second.anchorDiff;
    if (ambiguous) continue;

    attributedUnitsByBill.set(
      best.billId,
      (attributedUnitsByBill.get(best.billId) ?? 0) + eventUnits,
    );
  }

  for (const entry of preparedBills) {
    const attributedUnits = attributedUnitsByBill.get(entry.bill.id) ?? 0;
    if (attributedUnits <= 0) continue;
    const targets = billExactTargetAmounts(entry.bill).map(toMinorUnits);
    if (targets.some((target) => attributedUnits >= target)) {
      claimedBillIds.add(entry.bill.id);
    }
  }

  // ── Layer 2a: 扣款帳戶帳單精準比對（應繳總額／已繳金額） ──────────────
  type BillEdge = {
    billId: string;
    outflowId: string;
    matchesStatement: boolean;
    supporting: boolean;
    anchorDiff: number;
  };
  const paymentAccountEdges: BillEdge[] = [];
  for (const entry of preparedBills) {
    if (claimedBillIds.has(entry.bill.id) || !entry.paymentAccountId) continue;
    const targets = billExactTargetAmounts(entry.bill);
    if (targets.length === 0) continue;

    for (const outflow of outflows) {
      if (matchedOutflowIds.has(outflow.tx.id)) continue;
      if (outflow.tx.accountId !== entry.paymentAccountId) continue;
      if (outflow.currency !== entry.currency) continue;
      if (outflow.day < entry.window.from || outflow.day > entry.window.to)
        continue;
      if (!targets.includes(outflow.absAmount)) continue;

      const supporting = hasCardPaymentSupportingText(outflow.tx, entry.card);
      paymentAccountEdges.push({
        billId: entry.bill.id,
        outflowId: outflow.tx.id,
        matchesStatement:
          entry.bill.statementAmount !== null &&
          entry.bill.statementAmount > 0 &&
          outflow.absAmount === entry.bill.statementAmount,
        supporting,
        anchorDiff: Math.abs(dayDifference(outflow.day, entry.window.anchor)),
      });
    }
  }

  paymentAccountEdges.sort((left, right) => {
    if (left.matchesStatement !== right.matchesStatement)
      return left.matchesStatement ? -1 : 1;
    if (left.supporting !== right.supporting) return left.supporting ? -1 : 1;
    if (left.anchorDiff !== right.anchorDiff)
      return left.anchorDiff - right.anchorDiff;
    const billCmp = left.billId.localeCompare(right.billId);
    if (billCmp !== 0) return billCmp;
    return left.outflowId.localeCompare(right.outflowId);
  });

  for (const edge of paymentAccountEdges) {
    if (
      claimedBillIds.has(edge.billId) ||
      matchedOutflowIds.has(edge.outflowId)
    )
      continue;
    claimedBillIds.add(edge.billId);
    matchedOutflowIds.add(edge.outflowId);
  }

  // ── Layer 2b: 扣款帳戶分次繳款加總（2～3 筆帶繳費／轉帳／銀行語意） ─────
  for (const entry of preparedBills) {
    if (claimedBillIds.has(entry.bill.id) || !entry.paymentAccountId) continue;
    const target =
      entry.bill.paidAmount !== null && entry.bill.paidAmount > 0
        ? entry.bill.paidAmount
        : entry.bill.isPaid === 1 &&
            entry.bill.statementAmount !== null &&
            entry.bill.statementAmount > 0
          ? entry.bill.statementAmount
          : null;
    if (target === null) continue;

    const candidates = outflows.filter(
      (outflow) =>
        !matchedOutflowIds.has(outflow.tx.id) &&
        outflow.tx.accountId === entry.paymentAccountId &&
        outflow.currency === entry.currency &&
        outflow.day >= entry.window.from &&
        outflow.day <= entry.window.to &&
        outflow.absAmount < target &&
        hasCardPaymentSupportingText(outflow.tx, entry.card),
    );
    const subset = findUniqueSubsetSum(candidates, target, 3);
    if (subset) {
      claimedBillIds.add(entry.bill.id);
      for (const item of subset) matchedOutflowIds.add(item.tx.id);
    }
  }

  // ── Layer 2c: 扣款帳戶有語意防護的最低應繳比對 ─────────────────────────
  const minPaymentEdges: BillEdge[] = [];
  for (const entry of preparedBills) {
    if (claimedBillIds.has(entry.bill.id) || !entry.paymentAccountId) continue;
    const minPayment = entry.bill.minimumPayment;
    if (minPayment === null || minPayment <= 0) continue;

    for (const outflow of outflows) {
      if (matchedOutflowIds.has(outflow.tx.id)) continue;
      if (outflow.tx.accountId !== entry.paymentAccountId) continue;
      if (outflow.currency !== entry.currency) continue;
      if (outflow.day < entry.window.from || outflow.day > entry.window.to)
        continue;
      if (outflow.absAmount !== minPayment) continue;
      if (!hasCardPaymentSupportingText(outflow.tx, entry.card)) continue;

      minPaymentEdges.push({
        billId: entry.bill.id,
        outflowId: outflow.tx.id,
        matchesStatement: false,
        supporting: true,
        anchorDiff: Math.abs(dayDifference(outflow.day, entry.window.anchor)),
      });
    }
  }

  minPaymentEdges.sort((left, right) => {
    if (left.anchorDiff !== right.anchorDiff)
      return left.anchorDiff - right.anchorDiff;
    const billCmp = left.billId.localeCompare(right.billId);
    if (billCmp !== 0) return billCmp;
    return left.outflowId.localeCompare(right.outflowId);
  });

  for (const edge of minPaymentEdges) {
    if (
      claimedBillIds.has(edge.billId) ||
      matchedOutflowIds.has(edge.outflowId)
    )
      continue;
    claimedBillIds.add(edge.billId);
    matchedOutflowIds.add(edge.outflowId);
  }

  // ── Layer 3: 未認領帳單的跨行繳費備援 ──────────────────────────────────
  type CrossBankEdge = {
    billId: string;
    outflowId: string;
    mentionsIssuer: boolean;
    supporting: boolean;
    matchesStatement: boolean;
    anchorDiff: number;
  };

  const crossBankEdges: CrossBankEdge[] = [];
  const rawCrossBankByBill = new Map<string, CrossBankEdge[]>();
  const rawCrossBankByOutflow = new Map<string, number>();

  for (const entry of preparedBills) {
    if (claimedBillIds.has(entry.bill.id)) continue;
    const targets = billExactTargetAmounts(entry.bill);
    if (targets.length === 0) continue;

    for (const outflow of outflows) {
      if (matchedOutflowIds.has(outflow.tx.id)) continue;
      if (outflow.currency !== entry.currency) continue;
      if (outflow.day < entry.window.from || outflow.day > entry.window.to)
        continue;
      if (!targets.includes(outflow.absAmount)) continue;

      const payerAccount = accountsById.get(outflow.tx.accountId);
      if (payerAccount && entry.card && !canPayFrom(payerAccount, entry.card))
        continue;

      const supporting = hasCardPaymentSupportingText(outflow.tx, entry.card);
      const issuerMatch =
        isDepositCardPaymentText(outflow.tx) ||
        mentionsCardIssuer(outflow.text, entry.card);
      const edge: CrossBankEdge = {
        billId: entry.bill.id,
        outflowId: outflow.tx.id,
        mentionsIssuer: issuerMatch,
        supporting,
        matchesStatement:
          entry.bill.statementAmount !== null &&
          entry.bill.statementAmount > 0 &&
          outflow.absAmount === entry.bill.statementAmount,
        anchorDiff: Math.abs(dayDifference(outflow.day, entry.window.anchor)),
      };

      if (supporting) {
        if (!isCommonRoundAmount(outflow.absAmount) || issuerMatch) {
          crossBankEdges.push(edge);
        }
      } else if (
        !isCommonRoundAmount(outflow.absAmount) &&
        outflow.absAmount >= 500
      ) {
        const list = rawCrossBankByBill.get(entry.bill.id) ?? [];
        list.push(edge);
        rawCrossBankByBill.set(entry.bill.id, list);
        rawCrossBankByOutflow.set(
          outflow.tx.id,
          (rawCrossBankByOutflow.get(outflow.tx.id) ?? 0) + 1,
        );
      }
    }
  }

  // 無語意線索的跨行比對只在「該帳單與該筆支出雙向唯一」且非小額整數時才採用。
  for (const list of rawCrossBankByBill.values()) {
    if (list.length !== 1) continue;
    const sole = list[0]!;
    if ((rawCrossBankByOutflow.get(sole.outflowId) ?? 0) === 1) {
      crossBankEdges.push(sole);
    }
  }

  crossBankEdges.sort((left, right) => {
    if (left.mentionsIssuer !== right.mentionsIssuer)
      return left.mentionsIssuer ? -1 : 1;
    if (left.supporting !== right.supporting) return left.supporting ? -1 : 1;
    if (left.matchesStatement !== right.matchesStatement)
      return left.matchesStatement ? -1 : 1;
    if (left.anchorDiff !== right.anchorDiff)
      return left.anchorDiff - right.anchorDiff;
    const billCmp = left.billId.localeCompare(right.billId);
    if (billCmp !== 0) return billCmp;
    return left.outflowId.localeCompare(right.outflowId);
  });

  for (const edge of crossBankEdges) {
    if (
      claimedBillIds.has(edge.billId) ||
      matchedOutflowIds.has(edge.outflowId)
    )
      continue;
    claimedBillIds.add(edge.billId);
    matchedOutflowIds.add(edge.outflowId);
  }

  return matchedOutflowIds;
}

function billExactTargetAmounts(bill: CardPaymentBill) {
  const values = new Set<number>();
  if (bill.statementAmount !== null && bill.statementAmount > 0)
    values.add(bill.statementAmount);
  if (bill.paidAmount !== null && bill.paidAmount > 0)
    values.add(bill.paidAmount);
  return [...values];
}

/** 將金額換算為最小整數單位（百分位），避免外幣小數加總的浮點誤差。 */
function toMinorUnits(amount: number) {
  return Math.round(amount * 100);
}

/**
 * 尋找唯一一組 2 筆（若無則 3 筆）加總等於 target 的子集；若有多組解則放棄以避免誤配。
 */
function findUniqueSubsetSum<T extends { absAmount: number }>(
  items: T[],
  target: number,
  maxSize: 2 | 3,
): T[] | null {
  if (items.length < 2 || items.length > 20) return null;
  const targetUnits = toMinorUnits(target);
  const units = items.map((item) => toMinorUnits(item.absAmount));

  let pairMatch: T[] | null = null;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (units[i]! + units[j]! !== targetUnits) continue;
      if (pairMatch) return null;
      pairMatch = [items[i]!, items[j]!];
    }
  }
  if (pairMatch) return pairMatch;
  if (maxSize < 3 || items.length < 3) return null;

  let tripleMatch: T[] | null = null;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const partial = units[i]! + units[j]!;
      if (partial >= targetUnits) continue;
      for (let k = j + 1; k < items.length; k++) {
        if (partial + units[k]! !== targetUnits) continue;
        if (tripleMatch) return null;
        tripleMatch = [items[i]!, items[j]!, items[k]!];
      }
    }
  }
  return tripleMatch;
}
