import forge from "node-forge";
import { depositAccountName } from "../deposit-account-name";
import { loanAccountName } from "../loan-account-name";
import type {
  BankAccount,
  BankBalanceSnapshot,
  BankTransaction,
  CreditCardBill,
} from "../financial-types";
import { z } from "zod";
import { BANK_SYNC_MONTHS } from "../sync-window";
import { creditCardLiabilityBalance } from "../credit-card-liability";

export const hncbConfigSchema = z.object({
  userId: z.string().min(1).optional(),
  account: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
  captcha: z
    .string()
    .regex(/^\d{4,8}$/)
    .optional(),
  // App API 虛擬裝置身分。舊網銀瀏覽器欄位（loginMode、sessionCookies、
  // browserSessionId 等）不再宣告，zod 解析時自動剔除，既有設定直接改走
  // App API 唯一路徑。
  deviceCode: z.guid().optional(),
  randomNumber: z.guid().optional(),
  pendingSession: z.string().optional(),
  pendingSessionExpiresAt: z.string().optional(),
});

/**
 * 身分欄位（身分證字號／使用者代號）變更時重置虛擬裝置與待接續 session；
 * 只換密碼不清裝置，避免每次改密碼都重走新裝置啟用（比照中信分級）。
 */
export const hncbIdentityReset = {
  fields: ["userId", "account"],
  reset: [
    "deviceCode",
    "randomNumber",
    "pendingSession",
    "pendingSessionExpiresAt",
  ],
} as const;

export type HncbConfig = z.infer<typeof hncbConfigSchema>;

/**
 * 信用卡多張歸戶成單一帳戶（比照玉山 credit:esun:main）：帳戶 ID 不隨
 * 主要卡末四碼改變，卡別以交易的 cardLast4 區分。舊版以末四碼建的
 * credit:hncb:<last4> 帳戶由 repository 收斂合併至此帳戶。
 */
export const HNCB_CREDIT_ACCOUNT_ID = "credit:hncb:main";

/**
 * 華南信用卡交易 source_id 查詢範圍：同時涵蓋舊網銀 v2 與 App API v3，
 * 未出帳防降級與跨 ID 合併才不會漏掉任一版本。卡號末四碼固定在版本段後，
 * v3 的生命週期段（unbilled／bill:<期別>）在其後，不影響擷取。
 */
export const HNCB_CARD_TX_SOURCE_PATTERN = "hncb:card:tx:%";

export function hncbCardLast4FromSourceId(
  sourceId: string,
): string | undefined {
  return sourceId.match(/^hncb:card:tx:v[23]:(\d{4}):/)?.[1];
}

export function parseHncbConfig(config: unknown): HncbConfig {
  return hncbConfigSchema.parse(config);
}

export type HncbPayloads = {
  depositOverviewHtml?: string;
  unbilledHtml?: string;
  billsHtml?: string[];
};

export type HncbData = {
  bankAccounts: Array<Omit<BankAccount, "id" | "connectorId">>;
  bankBalanceSnapshots: Array<Omit<BankBalanceSnapshot, "id" | "connectorId">>;
  bankTransactions: Array<Omit<BankTransaction, "id" | "connectorId">>;
  creditCardBills: Array<Omit<CreditCardBill, "id" | "connectorId">>;
  cardUnbilledComplete: boolean;
};

export function parseHncbData(
  payloads: HncbPayloads,
  now = new Date(),
): HncbData {
  const bankAccounts: Array<Omit<BankAccount, "id" | "connectorId">> = [];
  const bankBalanceSnapshots: Array<
    Omit<BankBalanceSnapshot, "id" | "connectorId">
  > = [];
  const bankTransactions: Array<Omit<BankTransaction, "id" | "connectorId">> =
    [];
  const creditCardBills: Array<Omit<CreditCardBill, "id" | "connectorId">> = [];

  const asOfAt = now.toISOString();

  if (payloads.depositOverviewHtml) {
    const depositData = parseDepositOverview(
      payloads.depositOverviewHtml,
      asOfAt,
    );
    bankAccounts.push(...depositData.accounts);
    bankBalanceSnapshots.push(...depositData.snapshots);
  }

  const cardData =
    payloads.unbilledHtml ||
    (payloads.billsHtml && payloads.billsHtml.length > 0)
      ? parseCreditCards(
          payloads.unbilledHtml,
          payloads.billsHtml ?? [],
          asOfAt,
        )
      : {
          accounts: [],
          snapshots: [],
          transactions: [],
          bills: [],
          cardUnbilledComplete: false,
        };
  bankAccounts.push(...cardData.accounts);
  bankBalanceSnapshots.push(...cardData.snapshots);
  bankTransactions.push(...cardData.transactions);
  creditCardBills.push(...cardData.bills);

  return {
    bankAccounts,
    bankBalanceSnapshots,
    bankTransactions,
    creditCardBills,
    cardUnbilledComplete: cardData.cardUnbilledComplete,
  };
}

/**
 * App API（Ixtein adapter）回應 payload；各欄位為對應交易 rsData 的寬鬆
 * unknown，parser 內安全取欄位。各欄位對應 App API 交易：
 * - `depositHome`：mtxqu001 home（`accountDataList`）
 * - `foreignDepositHome`：mfxqu001 home（`accountDatas`）
 * - `cardHome`：mccqu001 home（`creditCards`、應繳摘要）
 * - `unbilled`：mccqu004 querybill 的 `pendingbillData`（或含該鍵的整包）
 * - `bills`：mccqu003 querybill 的 `billData` 陣列；元素可為 billData 本身
 *   （自帶 billYear/billMonth）或 `{ billYear, billMonth, billData }` 標記包裝
 * - `loanHome`：mlnqu002 home（`detailList`）
 */
export type HncbApiPayloads = {
  depositHome?: unknown;
  foreignDepositHome?: unknown;
  cardHome?: unknown;
  unbilled?: unknown;
  bills?: unknown[];
  loanHome?: unknown;
};

type ApiRecord = Record<string, unknown>;
type ApiAccount = HncbData["bankAccounts"][number];
type ApiSnapshot = HncbData["bankBalanceSnapshots"][number];
type ApiTransaction = HncbData["bankTransactions"][number];
type ApiBill = HncbData["creditCardBills"][number];

/**
 * 解析 App API payload 成與 HTML 版相同的 HncbData 形狀與 source_id，
 * 讓既有 D1 資料去重／未出帳配對不失效。raw 只放白名單遮罩欄位
 * （末四碼、種類、金額），不放完整帳號／卡號；既有 HTML 存款 raw 放
 * parsed（含 accountNo），新 parser 不比照。
 */
export function parseHncbApiData(
  payloads: HncbApiPayloads,
  now = new Date(),
): HncbData {
  const asOfAt = now.toISOString();
  const bankAccounts: ApiAccount[] = [];
  const bankBalanceSnapshots: ApiSnapshot[] = [];
  const bankTransactions: ApiTransaction[] = [];
  const creditCardBills: ApiBill[] = [];

  for (const [home, foreign] of [
    [payloads.depositHome, false],
    [payloads.foreignDepositHome, true],
  ] as const) {
    if (home === undefined) continue;
    const deposits = parseApiDeposits(home, foreign, asOfAt);
    bankAccounts.push(...deposits.accounts);
    bankBalanceSnapshots.push(...deposits.snapshots);
  }

  const card = parseApiCreditCards(payloads, asOfAt, now);
  bankAccounts.push(...card.accounts);
  bankBalanceSnapshots.push(...card.snapshots);
  bankTransactions.push(...card.transactions);
  creditCardBills.push(...card.bills);

  if (payloads.loanHome !== undefined) {
    const loans = parseApiLoans(payloads.loanHome, asOfAt, now);
    bankAccounts.push(...loans.accounts);
    bankBalanceSnapshots.push(...loans.snapshots);
  }

  return {
    bankAccounts: dedupeBySourceId(bankAccounts),
    bankBalanceSnapshots: dedupeBySourceId(bankBalanceSnapshots),
    bankTransactions: dedupeTransactions(bankTransactions),
    creditCardBills: dedupeBySourceId(creditCardBills),
    cardUnbilledComplete: card.cardUnbilledComplete,
  };
}

function dedupeBySourceId<T extends { sourceId: string }>(rows: T[]): T[] {
  return [...new Map(rows.map((row) => [row.sourceId, row])).values()];
}

function parseApiDeposits(home: unknown, foreign: boolean, asOfAt: string) {
  const accounts: ApiAccount[] = [];
  const snapshots: ApiSnapshot[] = [];
  const root = unwrapApiPayload(home);
  const rows = depositRows(root, foreign);

  for (const row of rows) {
    const accountNo = apiText(
      row.accountNo ?? row.account ?? row.accountNumber,
    ).replace(/\D/g, "");
    const isTimeDeposit =
      apiBool(row.isTimeDeposit) || /定存|定期/.test(apiText(row.accountType));
    const currency = foreign
      ? normalizeApiCurrency(
          row.currencyId ?? row.currency ?? row.currencyName ?? row.currId,
        )
      : "TWD";
    // 外幣幣別無法辨識時不猜，略過該列，避免寫入錯誤幣別帳戶。
    if (!currency) continue;
    if (!accountNo && !isTimeDeposit) continue;
    const balance = parseApiAmount(
      row.balance ?? row.accountBalance ?? row.depositBalance,
    );
    if (balance === undefined) continue;
    const availableBalance = parseApiAmount(
      row.availableBalance ?? row.availBalance ?? row.usableBalance,
    );
    const accountTypeStr = apiText(row.accountType);
    const nickName = apiText(row.nickName ?? row.nickname ?? row.accountName);
    const last4 = accountNo.slice(-4);
    // 定存是彙總列：加 `:time-deposit` 段與同帳號活存區分，第三段仍是
    // 帳號（符合 deposit-source-registry 約定）；帳號缺失時以彙總列識別。
    const identity = accountNo || "time-deposit";
    const suffix = isTimeDeposit && accountNo ? ":time-deposit" : "";
    const sourceId = `bank:hncb:${identity}:${currency}${suffix}`;

    accounts.push({
      sourceId,
      institutionName: "華南銀行",
      accountName: depositAccountName(
        nickName || accountTypeStr,
        accountNo,
        isTimeDeposit ? "華南定期存款" : `華南${accountTypeStr || "存款帳戶"}`,
      ),
      accountType: isTimeDeposit
        ? "time_deposit"
        : /支票|支存/.test(accountTypeStr)
          ? "checking"
          : "savings",
      currency,
      raw: {
        last4: last4 || undefined,
        accountType: accountTypeStr || undefined,
        isTimeDeposit: isTimeDeposit || undefined,
        timeDepositCount: parseApiInt(row.timeDepositCount),
        currency,
      },
    });
    snapshots.push({
      accountId: sourceId,
      sourceId: `snapshot:hncb:${identity}:${currency}${suffix}`,
      balance,
      availableBalance: availableBalance ?? balance,
      currency,
      asOfAt,
      raw: { balance, availableBalance: availableBalance ?? balance },
    });
  }
  return { accounts, snapshots };
}

/** 存款列清單；外幣可能依幣別分組巢狀一層，攤平並繼承外層幣別欄位。 */
function depositRows(root: unknown, foreign: boolean): ApiRecord[] {
  const list = Array.isArray(root)
    ? root
    : isApiRecord(root)
      ? (root[foreign ? "accountDatas" : "accountDataList"] ??
        root.accountDataList ??
        root.accountDatas)
      : undefined;
  if (!Array.isArray(list)) return [];
  const rows: ApiRecord[] = [];
  for (const item of list) {
    if (!isApiRecord(item)) continue;
    const nested = item.accounts ?? item.accountList ?? item.accountDatas;
    if (Array.isArray(nested) && nested.some(isApiRecord)) {
      for (const child of nested) {
        if (isApiRecord(child)) rows.push({ ...item, ...child });
      }
    } else {
      rows.push(item);
    }
  }
  return rows;
}

type ParsedApiBill = {
  period: string;
  statementAmount?: number;
  paidAmount?: number;
  minimumPayment: number;
  statementClosingDate?: string;
  paymentDueDate?: string;
  creditLimit?: number;
  totalAmount?: number;
  noBill: boolean;
  hasDetails: boolean;
  transactions: ApiTransaction[];
};

function parseApiCreditCards(
  payloads: HncbApiPayloads,
  asOfAt: string,
  now: Date,
) {
  const accounts: ApiAccount[] = [];
  const snapshots: ApiSnapshot[] = [];
  const transactions: ApiTransaction[] = [];
  const bills: ApiBill[] = [];

  const cardHome = unwrapApiPayload(payloads.cardHome);
  const cardHomeRecord = isApiRecord(cardHome) ? cardHome : {};
  const creditCards = Array.isArray(cardHome)
    ? cardHome.filter(isApiRecord)
    : Array.isArray(cardHomeRecord.creditCards)
      ? cardHomeRecord.creditCards.filter(isApiRecord)
      : [];
  const cardLast4s = creditCards
    .map((card) =>
      extractApiCardLast4(card.cardNo ?? card.cardNoMask ?? card.cardNumber),
    )
    .filter((last4): last4 is string => Boolean(last4));
  let primaryCardLast4 = cardLast4s[0] ?? "main";
  let creditLimit = parseApiAmount(
    cardHomeRecord.creditLimit ?? cardHomeRecord.totalCreditLimit,
  );
  for (const card of creditCards) {
    creditLimit ??= parseApiAmount(card.creditLimit);
  }

  const parsedBills: ParsedApiBill[] = [];
  let sawNoBill = false;
  for (const entry of payloads.bills ?? []) {
    const record = unwrapBillRecord(entry);
    if (!record || apiText(record.billType) === "2") continue;
    const parsed = parseApiBillRecord(record, false, now, primaryCardLast4);
    if (parsed.noBill) {
      sawNoBill = true;
      continue;
    }
    if (parsed.creditLimit !== undefined) creditLimit ??= parsed.creditLimit;
    parsedBills.push(parsed);
  }
  parsedBills.sort((a, b) => b.period.localeCompare(a.period));
  const limitedBills = dedupeByPeriod(parsedBills).slice(0, BANK_SYNC_MONTHS);

  const unbilledRecord = unwrapUnbilledRecord(payloads.unbilled);
  const unbilledUsable =
    unbilledRecord !== undefined &&
    apiText(unbilledRecord.billType) !== "2" &&
    !apiBool(unbilledRecord.noCard);
  const unbilled = unbilledUsable
    ? parseApiBillRecord(unbilledRecord, true, now, primaryCardLast4)
    : undefined;
  if (unbilled?.creditLimit !== undefined) {
    creditLimit ??= unbilled.creditLimit;
  }
  // 未出帳明確存在（noBill、明細陣列或總額）且未被筆數上限截斷才算完整；
  // noBill 是完整空清單。payload 缺失或只有空物件不算明確存在。
  const cardUnbilledComplete = Boolean(
    unbilledUsable &&
    unbilled &&
    (unbilled.noBill ||
      unbilled.hasDetails ||
      unbilled.totalAmount !== undefined) &&
    !apiBool(unbilledRecord?.limitFlag) &&
    !apiBool(unbilledRecord?.moreDataFlag),
  );

  if (primaryCardLast4 === "main") {
    const detailLast4 = [...limitedBills, ...(unbilled ? [unbilled] : [])]
      .flatMap((bill) => bill.transactions)
      .find((tx) => tx.cardLast4)?.cardLast4;
    if (detailLast4) primaryCardLast4 = detailLast4;
  }

  const hasCard =
    creditCards.length > 0 ||
    apiBool(cardHomeRecord.hasCreditCard) ||
    limitedBills.length > 0 ||
    Boolean(unbilled && (unbilled.hasDetails || unbilled.noBill));
  if (!hasCard) {
    return { accounts, snapshots, transactions, bills, cardUnbilledComplete };
  }

  const mainAccountId = HNCB_CREDIT_ACCOUNT_ID;
  accounts.push({
    sourceId: mainAccountId,
    institutionName: "華南銀行",
    accountName: "華南信用卡",
    accountType: "credit",
    currency: "TWD",
    creditLimit,
    raw: {
      cardLast4: primaryCardLast4 === "main" ? undefined : primaryCardLast4,
      cardCount: creditCards.length || undefined,
    },
  });

  for (const bill of limitedBills) {
    const statementAmount =
      bill.statementAmount ?? netSpendSum(bill.transactions);
    if (bill.period) {
      bills.push({
        accountId: mainAccountId,
        sourceId: `hncb:card:bill:${bill.period}`,
        billingPeriod: bill.period,
        statementAmount,
        minimumPayment: bill.minimumPayment,
        paidAmount: bill.paidAmount,
        isPaid:
          statementAmount <= 0
            ? true
            : bill.paidAmount !== undefined
              ? bill.paidAmount >= statementAmount
              : undefined,
        statementClosingDate: bill.statementClosingDate,
        paymentDueDate: bill.paymentDueDate,
        currency: "TWD",
        raw: {
          period: bill.period,
          statementAmount,
          paidAmount: bill.paidAmount,
        },
      });
    }
    transactions.push(
      ...bill.transactions.map((tx) => ({ ...tx, accountId: mainAccountId })),
    );
  }

  const hasUnbilled = Boolean(
    unbilled &&
    (unbilled.noBill ||
      unbilled.hasDetails ||
      unbilled.totalAmount !== undefined),
  );
  if (unbilled && hasUnbilled && !unbilled.noBill) {
    transactions.push(
      ...unbilled.transactions.map((tx) => ({
        ...tx,
        accountId: mainAccountId,
      })),
    );
  }

  // 剩餘應繳 = 當期應繳扣除已繳（最低 0）；無帳單 payload 時才用
  // mccqu001 首頁摘要，paymentInfoType 1/2（無需繳費／已完成繳費）視為 0。
  const currentBill = limitedBills[0];
  const homeStatement = parseApiAmount(cardHomeRecord.paymentAmount);
  const homePaid = parseApiAmount(cardHomeRecord.paidAmount);
  const paymentInfoType = apiText(cardHomeRecord.paymentInfoType);
  const statementAmount = currentBill
    ? (currentBill.statementAmount ?? netSpendSum(currentBill.transactions))
    : sawNoBill
      ? 0
      : homeStatement;
  const paidAmount = currentBill ? currentBill.paidAmount : homePaid;
  const statementRemaining =
    !currentBill && (paymentInfoType === "1" || paymentInfoType === "2")
      ? 0
      : Math.max((statementAmount ?? 0) - (paidAmount ?? 0), 0);
  // 明細被截斷時以未出帳總額估負債；完整時以明細淨額為準（同 HTML 版）。
  const unbilledSum =
    !unbilled || unbilled.noBill
      ? 0
      : !cardUnbilledComplete && unbilled.totalAmount !== undefined
        ? Math.max(unbilled.totalAmount, 0)
        : netSpendSum(unbilled.transactions);

  if (currentBill || hasUnbilled || statementAmount !== undefined) {
    snapshots.push({
      accountId: mainAccountId,
      sourceId: "snapshot:hncb:credit:main",
      balance: creditCardLiabilityBalance(statementRemaining, unbilledSum),
      statementBalance: statementAmount,
      statementClosingDate: currentBill?.statementClosingDate,
      paymentDueDate:
        currentBill?.paymentDueDate ??
        parseApiDate(
          cardHomeRecord.dueDate,
          monthAnchorFromTimestamp(asOfAt),
          "future",
        ),
      noPaymentNeeded: statementRemaining + unbilledSum === 0,
      currency: "TWD",
      asOfAt,
      raw: {
        statementAmount,
        paidAmount,
        statementRemaining,
        pendingSum: unbilledSum,
      },
    });
  }

  return { accounts, snapshots, transactions, bills, cardUnbilledComplete };
}

function dedupeByPeriod(bills: ParsedApiBill[]): ParsedApiBill[] {
  const seen = new Set<string>();
  return bills.filter((bill) => {
    if (!bill.period) return true;
    if (seen.has(bill.period)) return false;
    seen.add(bill.period);
    return true;
  });
}

function parseApiBillRecord(
  record: ApiRecord,
  isUnbilled: boolean,
  now: Date,
  fallbackLast4: string,
): ParsedApiBill {
  const period = apiBillPeriod(record);
  const anchor = period
    ? { year: Number(period.slice(0, 4)), month: Number(period.slice(5, 7)) }
    : monthAnchorFromTimestamp(now.toISOString());
  const details = Array.isArray(record.details)
    ? record.details.filter(isApiRecord)
    : undefined;
  const closeDay = apiText(record.closeDateDD).replace(/\D/g, "");
  return {
    period,
    statementAmount: parseApiAmount(record.paymentAmount),
    paidAmount: parseApiAmount(record.paidAmount),
    minimumPayment: parseApiAmount(record.minPaymentAmount) ?? 0,
    statementClosingDate:
      parseApiDate(record.closeDate, anchor, "past") ??
      (period && closeDay
        ? `${period}-${closeDay.padStart(2, "0")}`
        : undefined),
    paymentDueDate: parseApiDate(record.dueDate, anchor, "future"),
    creditLimit: parseApiAmount(record.creditLimit),
    totalAmount: parseApiAmount(record.totalAmount),
    noBill: apiBool(record.noBill),
    hasDetails: details !== undefined,
    transactions: details
      ? parseApiCardDetails(
          details,
          anchor,
          isUnbilled,
          fallbackLast4,
          // 生命週期段區分同一筆消費所在的清單：未出帳固定 unbilled，
          // 帳單帶期別。期別缺失時用 unknown，仍與未出帳區分。
          isUnbilled ? "unbilled" : `bill:${period || "unknown"}`,
        )
      : [],
  };
}

function parseApiCardDetails(
  details: ApiRecord[],
  anchor: MonthAnchor,
  isUnbilled: boolean,
  fallbackLast4: string,
  lifecycle: string,
): ApiTransaction[] {
  const firstKnownLast4 =
    details
      .map((detail) => extractApiCardLast4(detail.cardNoMask ?? detail.cardNo))
      .find((last4): last4 is string => Boolean(last4)) ?? fallbackLast4;
  const transactions: ApiTransaction[] = [];
  // sourceId 含生命週期段（unbilled／bill:<期別>）：同卡同日同額的兩筆
  // 消費分屬未出帳與帳單、或兩期帳單時不會撞號被 dedupe 刪掉一筆。
  // 序號在同一份清單的同卡同日同額同方向群組內從 0 遞增；退款固定加
  // :credit 區分方向。同一筆消費結帳後 ID 由 unbilled 段換成 bill 段，
  // 靠 card-unbilled-write 的 mergeAcrossIds 合併（只合併已離開本次
  // 未出帳清單的舊列進本次取得的帳單列）。v3 與舊網銀 v2（銀行列號）
  // 序號不相容，舊交易由 repository 在同生命週期狀態下配對合併。
  const occurrences = new Map<string, number>();

  for (const detail of details) {
    const bankAmount = parseApiAmount(detail.txAmount ?? detail.amount);
    if (bankAmount === undefined || bankAmount === 0) continue;
    const authorizedAt = apiTxDate(detail, anchor);
    if (!authorizedAt) continue;
    const cardLast4 =
      extractApiCardLast4(detail.cardNoMask ?? detail.cardNo) ??
      firstKnownLast4;
    // 銀行正數為消費（存為負數），負數為繳款／退款（存為正數）。
    const amount = -bankAmount;
    const base = `hncb:card:tx:v3:${cardLast4}:${authorizedAt}:${Math.abs(amount)}:${lifecycle}`;
    const bucket = `${base}|${amount > 0 ? "credit" : "spend"}`;
    const sequence = occurrences.get(bucket) ?? 0;
    occurrences.set(bucket, sequence + 1);
    const postedDate =
      parseApiDate(detail.valueDate, anchor, "past") ??
      (isUnbilled ? undefined : authorizedAt);
    transactions.push({
      accountId: HNCB_CREDIT_ACCOUNT_ID,
      sourceId: `${base}:${sequence}${amount > 0 ? ":credit" : ""}`,
      authorizedAt,
      postedDate,
      description: normalizeApiDescription(
        maskApiText(
          apiText(detail.txMemo ?? detail.description ?? detail.memo),
        ),
      ),
      amount,
      currency: "TWD",
      status: "posted",
      cardLast4: cardLast4 === "main" ? undefined : cardLast4,
      raw: {
        ...(isUnbilled ? { unbilled: true } : {}),
        cardLast4: cardLast4 === "main" ? undefined : cardLast4,
        fxCurrencyId: normalizeApiCurrency(detail.fxCurrencyId),
        fxAmount: parseApiAmount(detail.fxAmount),
        country: apiText(detail.country) || undefined,
        installmentFlag: apiBool(detail.installmentFlag) || undefined,
      },
    });
  }
  return transactions;
}

function parseApiLoans(home: unknown, asOfAt: string, now: Date) {
  const accounts: ApiAccount[] = [];
  const snapshots: ApiSnapshot[] = [];
  const root = unwrapApiPayload(home);
  const list = Array.isArray(root)
    ? root
    : isApiRecord(root)
      ? (root.detailList ?? root.loanList ?? root.details)
      : undefined;
  if (!Array.isArray(list)) return { accounts, snapshots };
  const anchor = monthAnchorFromTimestamp(now.toISOString());

  for (const item of list) {
    if (!isApiRecord(item)) continue;
    const loanAccount = apiText(
      item.loanAccount ?? item.accountNo ?? item.loanAcctNo,
    ).replace(/\D/g, "");
    const balance = parseApiAmount(
      item.balance ?? item.loanBalance ?? item.remainingBalance,
    );
    if (!loanAccount || balance === undefined) continue;
    const productName = apiText(item.creditTypeName ?? item.productName);
    const category = /房|住宅|購屋/.test(productName)
      ? "housing"
      : /信|個人/.test(productName)
        ? "personal"
        : "other";
    const currency = normalizeApiCurrency(item.currency) ?? "TWD";
    const annualRatePct = parseApiAmount(
      item.interestRate ?? item.loanInterestRate ?? item.rate,
    );
    const paymentAmount = parseApiAmount(
      item.amountPayment ?? item.nextPaymentAmount ?? item.paymentAmount,
    );
    const nextPaymentDate = parseApiDate(
      item.nextPayDate ?? item.nextPaymentDate,
      anchor,
      "future",
    );
    const paidInstallments = parseApiInt(item.paidInstallment);
    const totalInstallments = parseApiInt(item.totalInstallment);
    // 貸款 sourceId 比照中信／兆豐／彰銀慣例 `loan:<connector>:<hash>`，
    // 不用 `bank:hncb:<帳號>:TWD`：那會被當成存款帳戶且在 sourceId 露完整帳號。
    // 快照 balance 為負債負數（-abs），同其他貸款 connector。
    const sourceId = `loan:hncb:${stableApiHash(`hncb:loan:${loanAccount}`)}`;
    const remaining = balance === 0 ? 0 : -Math.abs(balance);

    accounts.push({
      sourceId,
      institutionName: "華南銀行",
      accountName: loanAccountName(category, loanAccount),
      accountType: "loan",
      loanCategory: category,
      ...(annualRatePct !== undefined
        ? { loanInterestRate: annualRatePct }
        : {}),
      currency,
      raw: {
        last4: loanAccount.slice(-4) || undefined,
        productName: productName || undefined,
        initialAmount: parseApiAmount(item.amount),
        annualRatePct,
        nextPaymentDate,
        nextPaymentAmount: paymentAmount,
        totalPeriods: totalInstallments,
        paidPeriods: paidInstallments,
      },
    });
    snapshots.push({
      accountId: sourceId,
      sourceId: `snapshot:${sourceId}:${asOfAt.slice(0, 10)}`,
      balance: remaining,
      currency,
      asOfAt,
      ...(nextPaymentDate ? { paymentDueDate: nextPaymentDate } : {}),
      ...(paymentAmount !== undefined
        ? { loanPaymentAmount: paymentAmount }
        : {}),
      ...(paidInstallments !== undefined && totalInstallments !== undefined
        ? {
            loanInstallmentsPaid: paidInstallments,
            loanInstallmentsTotal: totalInstallments,
          }
        : {}),
      raw: { balance: remaining },
    });
  }
  return { accounts, snapshots };
}

function stableApiHash(value: string): string {
  return forge.md.sha256
    .create()
    .update(value, "utf8")
    .digest()
    .toHex()
    .slice(0, 16);
}

function isApiRecord(value: unknown): value is ApiRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 容忍整包信封：有 rsData 物件時以 rsData 為主、外層標記欄位補缺。 */
function unwrapApiPayload(value: unknown): unknown {
  if (isApiRecord(value) && isApiRecord(value.rsData)) {
    const { rsData, ...outer } = value;
    return { ...outer, ...rsData };
  }
  return value;
}

function unwrapBillRecord(entry: unknown): ApiRecord | undefined {
  const unwrapped = unwrapApiPayload(entry);
  if (!isApiRecord(unwrapped)) return undefined;
  if (isApiRecord(unwrapped.billData)) {
    const { billData, ...marker } = unwrapped;
    return { ...billData, ...marker };
  }
  return unwrapped;
}

function unwrapUnbilledRecord(value: unknown): ApiRecord | undefined {
  const unwrapped = unwrapApiPayload(value);
  if (!isApiRecord(unwrapped)) return undefined;
  return isApiRecord(unwrapped.pendingbillData)
    ? unwrapped.pendingbillData
    : unwrapped;
}

function apiText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function apiBool(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    return /^(y|yes|true|1|是)$/i.test(value.trim());
  }
  return false;
}

/**
 * 格式化金額字串轉數字：支援 `$`／`NT$`、逗號、負號、括號負數、
 * 尾端負號、`%` 與全形字元；「-」視為 0（無須繳款），缺失或無法
 * 解析回傳 undefined，讓呼叫端區分「沒有欄位」與「金額為 0」。
 */
function parseApiAmount(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  let text = value
    .replace(/[０-９]/g, (char) =>
      String.fromCharCode(char.charCodeAt(0) - 0xfee0),
    )
    .replace(/＄/g, "$")
    .replace(/，/g, ",")
    .replace(/．/g, ".")
    .replace(/－/g, "-")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .trim();
  if (!text) return undefined;
  if (/^-+$/.test(text)) return 0;
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  text = text.replace(/^(?:NT\$|TWD|\$)\s*/i, "").replace(/[$,\s%]/g, "");
  if (text.endsWith("-")) {
    negative = true;
    text = text.slice(0, -1);
  }
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return undefined;
  const amount = Number(text);
  if (!Number.isFinite(amount)) return undefined;
  const signed = negative ? -Math.abs(amount) : amount;
  return signed === 0 ? 0 : signed;
}

function parseApiInt(value: unknown): number | undefined {
  const amount = parseApiAmount(value);
  return amount !== undefined && amount >= 0 ? Math.trunc(amount) : undefined;
}

const API_CURRENCY_NAMES: Record<string, string> = {
  新臺幣: "TWD",
  新台幣: "TWD",
  臺幣: "TWD",
  台幣: "TWD",
  NTD: "TWD",
  美元: "USD",
  美金: "USD",
  日圓: "JPY",
  日幣: "JPY",
  歐元: "EUR",
  人民幣: "CNY",
  港幣: "HKD",
  澳幣: "AUD",
  英鎊: "GBP",
  加幣: "CAD",
  加拿大幣: "CAD",
  瑞士法郎: "CHF",
  紐幣: "NZD",
  紐西蘭幣: "NZD",
  新加坡幣: "SGD",
  南非幣: "ZAR",
  瑞典幣: "SEK",
  泰銖: "THB",
  韓元: "KRW",
  韓幣: "KRW",
};
const API_CURRENCY_CODES = new Set([
  "TWD",
  "USD",
  "JPY",
  "EUR",
  "CNY",
  "HKD",
  "AUD",
  "GBP",
  "CAD",
  "CHF",
  "NZD",
  "SGD",
  "ZAR",
  "SEK",
  "THB",
  "KRW",
]);

function normalizeApiCurrency(value: unknown): string | undefined {
  const text = apiText(value).toUpperCase();
  if (!text) return undefined;
  if (API_CURRENCY_NAMES[text]) return API_CURRENCY_NAMES[text];
  for (const [name, code] of Object.entries(API_CURRENCY_NAMES)) {
    if (text.includes(name)) return code;
  }
  const code = text.match(/[A-Z]{3}/)?.[0];
  return code && API_CURRENCY_CODES.has(code) ? code : undefined;
}

function extractApiCardLast4(value: unknown): string | undefined {
  const digits = apiText(value).replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : undefined;
}

function apiBillPeriod(record: ApiRecord): string {
  const yearText = apiText(record.billYear);
  const monthText = apiText(record.billMonth ?? record.creditCardBillMonth);
  // billMonth 可能是 "202610" 整段年月。
  const combined =
    monthText.match(/^(\d{4})(\d{2})$/) ?? yearText.match(/^(\d{4})(\d{2})$/);
  if (combined && !yearText.match(/^\d{3,4}$/)) {
    return `${combined[1]}-${combined[2]}`;
  }
  if (combined && monthText.match(/^\d{6}$/)) {
    return `${combined[1]}-${combined[2]}`;
  }
  let year = Number(yearText);
  const month = Number(monthText);
  if (!Number.isInteger(year) || month < 1 || month > 12) return "";
  if (year < 1900) year += 1911;
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** 消費日：txDateMM/DD 分欄，或 txDate 的 MM/DD／完整日期。 */
function apiTxDate(detail: ApiRecord, anchor: MonthAnchor): string | undefined {
  const month = apiText(detail.txDateMM).replace(/\D/g, "");
  const day = apiText(detail.txDateDD).replace(/\D/g, "");
  if (month && day) {
    const monthDay = `${month.padStart(2, "0")}/${day.padStart(2, "0")}`;
    return validApiDate(resolveCardTxDate(monthDay, anchor));
  }
  return parseApiDate(detail.txDate ?? detail.date, anchor, "past");
}

/**
 * 日期解析：支援 yyyyMMdd、民國 yyyMMdd、yyyy/MM/dd（-/. 分隔、民國年）、
 * ISO 日期與 MM/DD。MM/DD 以帳單年月推年：`past`（消費／入帳／結帳日）
 * 月份大於帳單月代表前一年；`future`（繳款截止日）月份小於帳單月
 * 代表次年（12 月帳單 1 月繳款）。
 */
function parseApiDate(
  value: unknown,
  anchor: MonthAnchor,
  direction: "past" | "future",
): string | undefined {
  const text = apiText(value);
  if (!text) return undefined;
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return validApiDate(`${iso[1]}-${iso[2]}-${iso[3]}`);
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) return validApiDate(`${compact[1]}-${compact[2]}-${compact[3]}`);
  const rocCompact = text.match(/^(\d{3})(\d{2})(\d{2})$/);
  if (rocCompact) {
    return validApiDate(
      `${Number(rocCompact[1]) + 1911}-${rocCompact[2]}-${rocCompact[3]}`,
    );
  }
  const parts = text.split(/[/.-]/).filter(Boolean);
  if (parts.length === 3) {
    let year = Number(parts[0]);
    if (!Number.isInteger(year)) return undefined;
    if (year < 100) year += 2000;
    else if (year < 1900) year += 1911;
    return validApiDate(
      `${year}-${(parts[1] ?? "").padStart(2, "0")}-${(parts[2] ?? "").padStart(2, "0")}`,
    );
  }
  if (parts.length === 2) {
    const month = Number(parts[0]);
    if (month < 1 || month > 12) return undefined;
    const year =
      direction === "past" && month > anchor.month
        ? anchor.year - 1
        : direction === "future" && month < anchor.month
          ? anchor.year + 1
          : anchor.year;
    return validApiDate(
      `${year}-${String(month).padStart(2, "0")}-${(parts[1] ?? "").padStart(2, "0")}`,
    );
  }
  return undefined;
}

function validApiDate(value: string): string | undefined {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? value
    : undefined;
}

/**
 * 比照舊 HTML parser 的 stripTags：連續空白（含全形空白、NBSP、tab）
 * 縮成一格並去頭尾，讓同一筆消費的 v2／v3 描述可直接比對合併。
 */
function normalizeApiDescription(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 明細說明中的長數字串（帳號／卡號）遮罩為末四碼。 */
function maskApiText(text: string): string {
  return text.replace(/\d[\d\s-]{9,}\d/g, (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 10 ? `****${digits.slice(-4)}` : match;
  });
}

function parseDepositOverview(html: string, asOfAt: string) {
  const accounts: Array<Omit<BankAccount, "id" | "connectorId">> = [];
  const snapshots: Array<Omit<BankBalanceSnapshot, "id" | "connectorId">> = [];
  const seen = new Set<string>();
  const normalized = normalizeHncbHtml(html);

  const rowRegex = /<tr[^>]*>([\s\S]*?<\/tr>)/gi;
  let match: RegExpExecArray | null;

  while ((match = rowRegex.exec(normalized)) !== null) {
    const parsed = parseDepositRow(extractCells(match[1] ?? ""));
    if (!parsed) continue;
    const sourceId = `bank:hncb:${parsed.accountNo}:${parsed.currency}`;
    if (seen.has(sourceId)) continue;
    seen.add(sourceId);

    accounts.push({
      sourceId,
      institutionName: "華南銀行",
      accountName: depositAccountName(
        parsed.accountTypeStr,
        parsed.accountNo,
        `華南${parsed.accountTypeStr || "存款帳戶"}`,
      ),
      accountType: parsed.accountTypeStr.includes("定")
        ? "time_deposit"
        : parsed.accountTypeStr.includes("活")
          ? "savings"
          : "checking",
      currency: parsed.currency,
      // 沒有辨識出幣別（空白或不在辨識清單內）時無法確認是否為臺幣；沒有餘額就不顯示，之後有餘額會自動恢復。
      ...(parsed.currencyStr === "" &&
      parsed.balanceStr !== "" &&
      parsed.balance === 0
        ? { inactiveAt: asOfAt }
        : {}),
      raw: parsed,
    });

    snapshots.push({
      accountId: sourceId,
      sourceId: `snapshot:hncb:${parsed.accountNo}:${parsed.currency}`,
      balance: parsed.balance,
      availableBalance: parsed.availableBalance,
      currency: parsed.currency,
      asOfAt,
      raw: {
        balance: parsed.balance,
        availableBalance: parsed.availableBalance,
      },
    });
  }

  return { accounts, snapshots };
}

/** 頁首「帳務總覽」列的查詢時間（YYYYMMDDHHmmss），位數與帳號相近，不可當成帳號。 */
const PAGE_TIMESTAMP_DIGITS =
  /^20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/;

function parseDepositRow(cells: string[]) {
  if (cells.length < 3) return null;
  const accountCell = cells.find((cell) => {
    const digits = cell.replace(/[^0-9]/g, "");
    return (
      digits.length >= 10 &&
      digits.length <= 16 &&
      !PAGE_TIMESTAMP_DIGITS.test(digits)
    );
  });
  if (!accountCell) return null;
  const accountNo = accountCell.replace(/[^0-9]/g, "");
  const accountTypeStr =
    cells.find((cell) => /活|支|定|儲|帳/.test(cell) && cell !== accountCell) ??
    "";
  const currencyStr =
    cells.find((cell) =>
      /新台幣|臺幣|NTD|TWD|USD|JPY|EUR|美金|日[圓円]/.test(cell),
    ) ?? "";
  const numericCells = cells.filter((cell) => {
    if (cell === accountCell) return false;
    const cleaned = cell.replace(/[$, ]/g, "");
    return /^[-+]?[0-9]+(?:\.[0-9]+)?$/.test(cleaned);
  });
  const balance = parseAmount(numericCells.at(-2) ?? numericCells.at(-1) ?? "");
  const availableBalance = parseAmount(
    numericCells.at(-1) ?? numericCells.at(-2) ?? "",
  );
  const currency =
    /新台幣|臺幣|NTD|TWD/.test(currencyStr) || currencyStr === ""
      ? "TWD"
      : /USD|美金/.test(currencyStr)
        ? "USD"
        : /JPY|日/.test(currencyStr)
          ? "JPY"
          : currencyStr.trim() || "TWD";

  return {
    accountNo,
    accountTypeStr,
    currencyStr,
    balanceStr: numericCells.at(-2) ?? numericCells.at(-1) ?? "",
    availBalanceStr: numericCells.at(-1) ?? "",
    balance,
    availableBalance,
    currency,
  };
}

function parseCreditCards(
  unbilledHtml: string | undefined,
  billsHtml: string[],
  asOfAt: string,
) {
  const snapshots: Array<Omit<BankBalanceSnapshot, "id" | "connectorId">> = [];
  const transactions: Array<Omit<BankTransaction, "id" | "connectorId">> = [];
  const bills: Array<Omit<CreditCardBill, "id" | "connectorId">> = [];

  let creditLimit: number | undefined;

  const parsedBills: Array<{
    period: string;
    statementAmount?: number;
    minimumPayment: number;
    statementClosingDate?: string;
    paymentDueDate?: string;
    isPaid?: boolean;
    cardLast4: string;
    creditLimit?: number;
    transactions: Array<Omit<BankTransaction, "id" | "connectorId">>;
  }> = [];

  for (const html of billsHtml) {
    if (!html) continue;
    const parsed = parseSingleBillHtml(html, false, asOfAt);
    if (!isUsefulBillParse(parsed)) continue;
    if (parsed.creditLimit !== undefined && creditLimit === undefined) {
      creditLimit = parsed.creditLimit;
    }
    parsedBills.push(parsed);
  }

  parsedBills.sort((a, b) => b.period.localeCompare(a.period));
  const limitedBills = parsedBills.slice(0, BANK_SYNC_MONTHS);

  const unbilled = unbilledHtml
    ? parseSingleBillHtml(unbilledHtml, true, asOfAt)
    : undefined;
  const unbilledText = unbilledHtml
    ? stripTags(normalizeHncbHtml(unbilledHtml))
    : "";
  const cardUnbilledComplete = Boolean(
    unbilled &&
    unbilled.skippedTransactionRows === 0 &&
    (unbilled.transactions.length > 0 ||
      isExplicitEmptyUnbilledText(unbilledText)),
  );
  if (unbilled && isUsefulBillParse(unbilled)) {
    if (unbilled.creditLimit !== undefined && creditLimit === undefined) {
      creditLimit = unbilled.creditLimit;
    }
  }

  if (
    limitedBills.length === 0 &&
    (!unbilled || !isUsefulBillParse(unbilled))
  ) {
    return {
      accounts: [],
      snapshots: [],
      transactions: [],
      bills: [],
      cardUnbilledComplete,
    };
  }

  const mainAccountId = HNCB_CREDIT_ACCOUNT_ID;

  for (const b of limitedBills) {
    // 頁面顯示「-」代表本期無須繳款（0），只有缺少應繳欄位時才以明細推算。
    const statementAmount = b.statementAmount ?? netSpendSum(b.transactions);
    if (b.period) {
      bills.push({
        accountId: mainAccountId,
        sourceId: `hncb:card:bill:${b.period}`,
        billingPeriod: b.period,
        statementAmount,
        minimumPayment: b.minimumPayment,
        statementClosingDate: b.statementClosingDate,
        paymentDueDate: b.paymentDueDate,
        currency: "TWD",
        raw: { period: b.period, statementAmount },
      });
    }
    transactions.push(
      ...b.transactions.map((t) => ({ ...t, accountId: mainAccountId })),
    );
  }

  const hasUnbilled = Boolean(unbilled && isUsefulBillParse(unbilled));
  if (unbilled && hasUnbilled) {
    transactions.push(
      ...unbilled.transactions.map((t) => ({
        ...t,
        accountId: mainAccountId,
      })),
    );
  }

  const accounts: Array<Omit<BankAccount, "id" | "connectorId">> = [
    {
      sourceId: mainAccountId,
      institutionName: "華南銀行",
      accountName: "華南信用卡",
      accountType: "credit",
      currency: "TWD",
      creditLimit,
    },
  ];

  const currentBill = limitedBills[0];
  const unbilledSum =
    unbilled && hasUnbilled ? netSpendSum(unbilled.transactions) : 0;
  const statementAmount = currentBill
    ? (currentBill.statementAmount ?? netSpendSum(currentBill.transactions))
    : 0;
  // 華南帳單頁沒有已繳金額，以帳單應繳總額作為剩餘應繳。
  const liability = statementAmount + unbilledSum;
  // 未出帳只有退款或繳款時淨額為 0，仍需寫入 0 元快照更新餘額。
  if (currentBill || hasUnbilled || liability > 0) {
    snapshots.push({
      accountId: mainAccountId,
      sourceId: "snapshot:hncb:credit:main",
      balance: creditCardLiabilityBalance(statementAmount, unbilledSum),
      statementBalance: currentBill ? statementAmount : undefined,
      statementClosingDate: currentBill?.statementClosingDate,
      paymentDueDate: currentBill?.paymentDueDate,
      noPaymentNeeded: liability === 0,
      currency: "TWD",
      asOfAt,
      raw: { statementAmount, pendingSum: unbilledSum },
    });
  }

  return {
    accounts,
    snapshots,
    transactions: dedupeTransactions(transactions),
    bills,
    cardUnbilledComplete,
  };
}

function isExplicitEmptyUnbilledText(text: string) {
  return /查無.{0,6}(?:資料|消費|明細)|無未出帳|目前無消費/u.test(text);
}

function isUsefulBillParse(parsed: {
  period: string;
  statementAmount?: number;
  creditLimit?: number;
  transactions: unknown[];
}) {
  return Boolean(
    parsed.period ||
    (parsed.statementAmount ?? 0) > 0 ||
    parsed.creditLimit !== undefined ||
    parsed.transactions.length > 0,
  );
}

/** 消費存為負數、繳款／退款存為正數；回傳扣除繳款與退款後的淨消費，最低為 0。 */
function netSpendSum(transactions: Array<Pick<BankTransaction, "amount">>) {
  const net = transactions.reduce(
    (sum, transaction) => sum - transaction.amount,
    0,
  );
  return net > 0 ? net : 0;
}

type MonthAnchor = { year: number; month: number };

function monthAnchorFromTimestamp(timestamp?: string): MonthAnchor {
  const date = timestamp ? new Date(timestamp) : new Date();
  const usable = Number.isNaN(date.getTime()) ? new Date() : date;
  return { year: usable.getUTCFullYear(), month: usable.getUTCMonth() + 1 };
}

// 華南信用卡明細只給 MM/DD，年份要從帳單年月推回；消費月份大於帳單月份代表跨年。
function resolveCardTxDate(dateStr: string, anchor: MonthAnchor) {
  const normalized = dateStr.replace(/[/.]/g, "-");
  const month = Number(normalized.slice(0, 2));
  const year =
    Number.isFinite(month) && month > anchor.month
      ? anchor.year - 1
      : anchor.year;
  return `${year}-${normalized}`;
}

function parseSingleBillHtml(
  html: string,
  isUnbilled: boolean,
  asOfAt?: string,
) {
  const normalized = normalizeHncbHtml(html);
  const text = stripTags(normalized);

  const periodMatch =
    text.match(/帳單年月[：:\s]*([0-9]{4})\s*[/年.-]\s*([0-9]{1,2})/) ||
    text.match(/帳單年月[：:\s]*([0-9]{6})/) ||
    text.match(/帳單年月[：:\s]*([0-9]{3})\s*[/年.-]\s*([0-9]{1,2})/);
  const limitMatch = text.match(/信用額度[：:\s]*([0-9,]+)/);
  const stmtDateMatch = text.match(
    /帳單結帳日[：:\s]*([0-9]{4}[/.-][0-9]{1,2}[/.-][0-9]{1,2})/,
  );
  const dueDateMatch = text.match(
    /繳款截止日[：:\s]*([0-9]{4}[/.-][0-9]{1,2}[/.-][0-9]{1,2})/,
  );
  let billingPeriod = "";
  if (periodMatch) {
    if (periodMatch[2]) {
      let year = Number(periodMatch[1]);
      if (year < 1900) year += 1911;
      billingPeriod = `${year}-${String(periodMatch[2]).padStart(2, "0")}`;
    } else if ((periodMatch[1] ?? "").length === 6) {
      const rawPeriod = periodMatch[1] ?? "";
      billingPeriod = `${rawPeriod.slice(0, 4)}-${rawPeriod.slice(4, 6)}`;
    }
  }

  const creditLimit = limitMatch ? parseAmount(limitMatch[1] ?? "") : undefined;
  // 「上期應繳總額」是明細表第一列，不可當成本期應繳。
  const statementAmount = parseLabeledAmount(text, [
    "累積應繳金額",
    "本期應繳總額",
    "本期應繳金額",
  ]);
  const minimumPayment = parseLabeledAmount(text, ["最低應繳金額"]) ?? 0;
  const statementClosingDate = stmtDateMatch
    ? normalizeDateStr(stmtDateMatch[1] ?? "")
    : undefined;
  const paymentDueDate = dueDateMatch
    ? normalizeDateStr(dueDateMatch[1] ?? "")
    : undefined;

  const cardLast4 = extractCardLast4(text) ?? "main";

  const anchor = billingPeriod
    ? {
        year: Number(billingPeriod.slice(0, 4)),
        month: Number(billingPeriod.slice(5, 7)),
      }
    : monthAnchorFromTimestamp(asOfAt);

  const transactions: Array<Omit<BankTransaction, "id" | "connectorId">> = [];
  let skippedTransactionRows = 0;
  const rowRegex = /<tr[^>]*>([\s\S]*?<\/tr>)/gi;
  let rowMatch: RegExpExecArray | null;
  let currentCardLast4 = cardLast4;

  while ((rowMatch = rowRegex.exec(normalized)) !== null) {
    const rowHtml = rowMatch[1] ?? "";
    const rowText = stripTags(rowHtml);

    const cardHeaderLast4 = extractCardLast4(rowText);
    if (cardHeaderLast4) {
      currentCardLast4 = cardHeaderLast4;
      continue;
    }

    if (
      rowText.includes("上期應繳總額") ||
      rowText.includes("消費小計") ||
      rowText.includes("本期應繳總額")
    ) {
      continue;
    }

    const cells = extractCells(rowHtml);
    const parsedRow = parseCreditTxRow(cells);
    if (!parsedRow) {
      if (
        cells[0]?.trim() !== "No." &&
        cells[1]?.trim() !== "消費日" &&
        cells.some((cell) => /^\d{2}[/.-]\d{2}$/.test(cell.trim()))
      ) {
        skippedTransactionRows += 1;
      }
      continue;
    }

    if (parsedRow.extraCardLast4) {
      currentCardLast4 = parsedRow.extraCardLast4;
    }

    const authorizedAt = resolveCardTxDate(parsedRow.txDateStr, anchor);
    const postedDate =
      parsedRow.postDateStr && /^\d{2}[/.-]\d{2}$/.test(parsedRow.postDateStr)
        ? resolveCardTxDate(parsedRow.postDateStr, anchor)
        : undefined;
    const sourceId = `hncb:card:tx:v2:${currentCardLast4}:${authorizedAt}:${Math.abs(parsedRow.amount)}:${parsedRow.no || "0"}`;

    transactions.push({
      accountId: HNCB_CREDIT_ACCOUNT_ID,
      sourceId,
      authorizedAt,
      postedDate: postedDate || (isUnbilled ? undefined : authorizedAt),
      description: parsedRow.description,
      amount: parsedRow.amount,
      currency: "TWD",
      status: "posted",
      cardLast4: currentCardLast4 === "main" ? undefined : currentCardLast4,
      raw: isUnbilled ? { ...parsedRow, unbilled: true } : parsedRow,
    });
  }

  distinguishUnnumberedCredits(transactions);

  return {
    period: billingPeriod,
    statementAmount,
    minimumPayment,
    statementClosingDate,
    paymentDueDate,
    creditLimit,
    cardLast4,
    transactions,
    skippedTransactionRows,
  };
}

/**
 * sourceId 以金額絕對值組成；同卡同日等額的消費與退款會撞號。
 * 消費沿用原 ID，只有與消費撞號的退款／繳款加上 `:credit`，既有 ID 不變。
 * HTML 明細有銀行序號時消費與退款序號不同、不會撞號；API 明細無序號，
 * 消費與退款各自從 0 遞增序號，撞號的退款同樣以 `:credit` 區分。
 */
function distinguishUnnumberedCredits(
  transactions: Array<Omit<BankTransaction, "id" | "connectorId">>,
) {
  const spendIds = new Set(
    transactions
      .filter((transaction) => transaction.amount < 0)
      .map((transaction) => transaction.sourceId),
  );
  for (const transaction of transactions) {
    if (transaction.amount > 0 && spendIds.has(transaction.sourceId)) {
      transaction.sourceId = `${transaction.sourceId}:credit`;
    }
  }
}

function extractCardLast4(text: string): string | undefined {
  return text.match(/\*{4,}\s*(\d{4})\b/)?.[1];
}

function parseCreditTxRow(cells: string[]) {
  if (cells[0] === "No." || cells[1] === "消費日") return null;
  const compact = cells.map((cell) => cell.trim());
  if (compact.length >= 8 && /^\d{2}[/.-]\d{2}$/.test(compact[1] ?? "")) {
    const extraCardStr = compact[8] ?? "";
    const extraCardLast4 = extraCardStr.includes("/")
      ? extraCardStr.split("/").at(-1)?.trim()
      : undefined;
    return {
      no: compact[0] ?? "",
      txDateStr: compact[1] ?? "",
      postDateStr: compact[2] ?? "",
      description: compact[3] ?? "",
      country: compact[4] ?? "",
      currency: compact[5] ?? "TWD",
      foreignAmtStr: compact[6] ?? "",
      twdAmtStr: compact[7] ?? "",
      extraCardLast4:
        extraCardLast4 && /^\d{4}$/.test(extraCardLast4)
          ? extraCardLast4
          : undefined,
      amount: signedCardAmount(compact[7] ?? ""),
    };
  }

  const dateIndexes = compact
    .map((cell, index) => (/^\d{2}[/.-]\d{2}$/.test(cell) ? index : -1))
    .filter((index) => index >= 0);
  if (dateIndexes.length === 0) return null;
  const txDateIdx = dateIndexes[0] ?? 0;
  const postDateIdx = dateIndexes[1];
  const amountIdx = findLastAmountIndex(compact, dateIndexes);
  if (amountIdx < 0) return null;
  const no = txDateIdx > 0 ? (compact[0] ?? "") : "";
  const description =
    compact.find(
      (cell, index) =>
        index > (postDateIdx ?? txDateIdx) &&
        index < amountIdx &&
        cell &&
        !/^(TW|TWD|USD|JPY|-)$/.test(cell),
    ) ?? "";
  const extraCardLast4 = compact.find((cell) => /\/\s*\d{4}$/.test(cell));
  return {
    no,
    txDateStr: compact[txDateIdx] ?? "",
    postDateStr: postDateIdx !== undefined ? (compact[postDateIdx] ?? "") : "",
    description,
    country: "",
    currency: "TWD",
    foreignAmtStr: "",
    twdAmtStr: compact[amountIdx] ?? "",
    extraCardLast4: extraCardLast4?.match(/(\d{4})$/)?.[1],
    amount: signedCardAmount(compact[amountIdx] ?? ""),
  };
}

function findLastAmountIndex(cells: string[], dateIndexes: number[]) {
  const lastDateIdx = dateIndexes.at(-1) ?? -1;
  for (let index = cells.length - 1; index > lastDateIdx; index -= 1) {
    const cell = cells[index] ?? "";
    if (!cell || cell === "-") continue;
    const cleaned = cell.replace(/[$, ]/g, "");
    if (/^[-+]?[0-9]+(?:\.[0-9]+)?$/.test(cleaned)) return index;
  }
  return -1;
}

function extractCells(rowHtml: string): string[] {
  const cells: string[] = [];
  const cellRegex = /<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
  let cellMatch: RegExpExecArray | null;
  while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
    cells.push(stripTags(cellMatch[1] ?? ""));
  }
  return cells;
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\u00a0/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function normalizeHncbHtml(html: string): string {
  return html
    .replace(/\u00a0/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#160;/g, " ");
}

/**
 * 帳單欄位值為「-」表示 0（例如本期無須繳款）；找不到欄位回傳 undefined。
 * 依 labels 順序取第一個出現的欄位。
 */
function parseLabeledAmount(
  text: string,
  labels: string[],
): number | undefined {
  for (const label of labels) {
    const match = text.match(
      new RegExp(`(?<!上期)${label}[：:\\s]*(-(?![0-9])|[0-9][0-9,]*)`),
    );
    if (match) return match[1] === "-" ? 0 : parseAmount(match[1] ?? "");
  }
  return undefined;
}

/** 銀行新臺幣金額正數為消費（存為負數），負數為繳款／退款（存為正數）。 */
function signedCardAmount(val: string): number {
  const amount = parseAmount(val);
  return amount === 0 ? 0 : -amount;
}

function parseAmount(val: string): number {
  if (!val) return 0;
  const cleaned = val.replace(/[$, ]/g, "").trim();
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : 0;
}

function normalizeDateStr(val: string): string {
  if (!val) return "";
  const parts = val.split(/[/.-]/);
  if (parts.length === 3) {
    let year = Number(parts[0]);
    if (year < 1900) year += 1911;
    const month = String(parts[1]).padStart(2, "0");
    const day = String(parts[2]).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return val;
}

function dedupeTransactions(
  txs: Array<Omit<BankTransaction, "id" | "connectorId">>,
) {
  const map = new Map<string, Omit<BankTransaction, "id" | "connectorId">>();
  for (const t of txs) {
    map.set(t.sourceId, t);
  }
  return Array.from(map.values());
}
