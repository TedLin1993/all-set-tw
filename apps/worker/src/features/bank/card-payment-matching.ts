import {
  getAutomaticTransferDay,
  type TransferMatchTransaction,
} from "./transfer-matching";

/** 存款扣款到信用卡端入帳之間容許的天數差（扣款日可早於入帳日最多 5 天，或晚 1 天）。 */
export const CARD_PAYMENT_POST_LAG_DAYS = 5;
export const CARD_PAYMENT_EARLY_RECEIPT_DAYS = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 台灣各銀行在存款摘要中常見的簡稱，對應金融機構代碼（用於卡費摘要辨識）。 */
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
  /(?:繳款|還款|扣繳|自扣|\b(?:payment\s+received|auto\s*pay|card\s*payment)\b)/iu;

/** 啟發式帳單／卡端配對的排除字樣：提款、金融卡、電支儲值、費用、貸款、交割、稅費與保費。 */
const CARD_PAYMENT_HEURISTIC_EXCLUDE_PATTERN =
  /(?:atm\s*(?:提款|領款|取款)|跨行提款|現金提款|無卡提款|提領現金|金融卡|簽帳卡|提款卡|現金卡|儲值卡|禮品卡|點數卡|會員卡|晶片卡|(?:一卡通|ipass|悠遊卡|easycard|全支付|街口|悠遊付|icash\s?pay|line\s?pay\s?money).*(?:儲值|加值|提領)|(?:儲值|加值|提領).*(?:一卡通|ipass|悠遊卡|easycard|全支付|街口|悠遊付|icash\s?pay|line\s?pay\s?money)|手續費|服務費|管理費|製卡費|掛失|補發|匯費|利息|股息|股利|配息|薪資|獎金|年費|房貸|信貸|車貸|貸款|學貸|交割|股票款|定期定額|申購|保費|保險|所得稅|牌照稅|房屋稅|地價稅)/iu;

/** 常見整數金額的卡端配對需有扣款帳戶或繳費管道佐證。 */
const CARD_PAYMENT_CHANNEL_PATTERN =
  /(?:轉帳|轉出|跨轉|跨行|網際轉|網銀|行動轉|全國繳費|ebill|ach|票據|票交|代扣|自扣|自動扣繳|扣繳|繳費|繳款|還款|卡款|卡費|transfer|remit|autopay|bill)/iu;

const NON_DEPOSIT_ACCOUNT_TYPES = new Set([
  "credit",
  "loan",
  "time_deposit",
  "stored_value",
]);

export type CardPaymentBill = {
  id?: string;
  accountId: string;
  statementAmount: number | null;
  paidAmount: number | null;
  currency: string;
  from: string;
  to: string;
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

function isCommonRoundAmount(absAmount: number) {
  return (
    absAmount === 500 ||
    (absAmount > 0 && absAmount % 1000 === 0 && absAmount <= 20_000)
  );
}

/** 一端有多個候選時保留歧義，其他配對的結果不能改變候選數。 */
function uniqueOutflowIds(
  groups: { id: string; supported?: boolean }[][],
  record: (id: string, index: number) => void,
) {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  const singles: { id: string; index: number }[] = [];
  for (const [index, candidates] of groups.entries()) {
    for (const { id } of candidates) {
      if (seen.has(id)) ambiguous.add(id);
      seen.add(id);
    }
    if (candidates.length === 1 && candidates[0]!.supported !== false)
      singles.push({ id: candidates[0]!.id, index });
  }
  return singles
    .filter(({ id }) => !ambiguous.has(id))
    .map(({ id, index }) => {
      record(id, index);
      return id;
    });
}

export function findAutomaticCardPaymentTransactionIds(input: {
  onMatch?: (id: string, target: { peer: string } | { bill: string }) => void;
  depositOutflows: TransferMatchTransaction[];
  cardPaymentReceipts: TransferMatchTransaction[];
  bills: CardPaymentBill[];
  paymentAccountByCardId: ReadonlyMap<string, string | null>;
}) {
  const outflows = input.depositOutflows.flatMap((tx) => {
    const day = getAutomaticTransferDay(tx);
    const text = normalizeText(tx.description, tx.counterparty);
    if (
      !day ||
      tx.status !== "posted" ||
      !isDepositAccountType(tx.accountType) ||
      !Number.isFinite(tx.amount) ||
      tx.amount >= 0 ||
      CARD_PAYMENT_HEURISTIC_EXCLUDE_PATTERN.test(text)
    )
      return [];
    return [
      {
        id: tx.id,
        accountId: tx.accountId,
        amount: -tx.amount,
        day,
        currency: tx.currency.trim().toUpperCase(),
        paymentText:
          CARD_PAYMENT_CHANNEL_PATTERN.test(text) ||
          isDepositCardPaymentText(tx),
      },
    ];
  });
  const receipts = input.cardPaymentReceipts.flatMap((tx) => {
    const day = getAutomaticTransferDay(tx);
    if (
      !day ||
      tx.status !== "posted" ||
      !Number.isFinite(tx.amount) ||
      !Number.isFinite(Date.parse(day)) ||
      !isCardPaymentReceivedText(tx)
    )
      return [];
    return [
      {
        id: tx.id,
        cardId: tx.accountId,
        amount: tx.amount,
        currency: tx.currency.trim().toUpperCase(),
        from: shiftDay(day, -CARD_PAYMENT_POST_LAG_DAYS),
        to: shiftDay(day, CARD_PAYMENT_EARLY_RECEIPT_DAYS),
      },
    ];
  });

  const receiptGroups = receipts.map((receipt) =>
    outflows
      .filter(
        (out) =>
          out.amount === receipt.amount &&
          out.currency === receipt.currency &&
          out.day >= receipt.from &&
          out.day <= receipt.to,
      )
      .map((out) => ({
        id: out.id,
        supported:
          !isCommonRoundAmount(out.amount) ||
          out.paymentText ||
          out.accountId === input.paymentAccountByCardId.get(receipt.cardId),
      })),
  );

  const billsWithReceipts = new Set<CardPaymentBill>();
  for (const receipt of receipts) {
    const possible = input.bills.filter(
      (bill) =>
        bill.accountId === receipt.cardId &&
        bill.currency.trim().toUpperCase() === receipt.currency &&
        bill.from <= receipt.to &&
        bill.to >= receipt.from &&
        receipt.amount <=
          Math.max(bill.statementAmount ?? 0, bill.paidAmount ?? 0),
    );
    const exact = possible.filter(
      (bill) =>
        receipt.amount === bill.statementAmount ||
        receipt.amount === bill.paidAmount,
    );
    // 等額優先；部分入帳也須能唯一歸屬，才能取代該期的帳單證據。
    const owners = exact.length ? exact : possible;
    if (owners.length === 1) billsWithReceipts.add(owners[0]!);
  }

  const billGroups = input.bills.map((bill) => {
    const payer = input.paymentAccountByCardId.get(bill.accountId);
    if (!payer || billsWithReceipts.has(bill)) return [];
    const currency = bill.currency.trim().toUpperCase();
    return outflows.filter(
      (out) =>
        out.accountId === payer &&
        out.currency === currency &&
        out.day >= bill.from &&
        out.day <= bill.to &&
        (out.amount === bill.statementAmount || out.amount === bill.paidAmount),
    );
  });

  return new Set([
    ...uniqueOutflowIds(receiptGroups, (id, i) =>
      input.onMatch?.(id, { peer: receipts[i]!.id }),
    ),
    ...uniqueOutflowIds(billGroups, (id, i) => {
      const bill = input.bills[i]!.id;
      if (bill) input.onMatch?.(id, { bill });
    }),
  ]);
}
