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
 * 主要卡末四碼改變，卡別以交易的 cardLast4 區分。
 */
export const HNCB_CREDIT_ACCOUNT_ID = "credit:hncb:main";

export function parseHncbConfig(config: unknown): HncbConfig {
  return hncbConfigSchema.parse(config);
}

export type HncbData = {
  bankAccounts: Array<Omit<BankAccount, "id" | "connectorId">>;
  bankBalanceSnapshots: Array<Omit<BankBalanceSnapshot, "id" | "connectorId">>;
  bankTransactions: Array<Omit<BankTransaction, "id" | "connectorId">>;
  creditCardBills: Array<Omit<CreditCardBill, "id" | "connectorId">>;
  cardUnbilledComplete: boolean;
};

/**
 * App API（Ixtein adapter）回應 payload；各欄位為對應交易的原始 rsData，
 * 附加資料抓取失敗時缺席，由 parser 安全取欄位。各欄位對應 App API 交易：
 * - `depositHome`：mtxqu001 home（`accountDataList`）
 * - `foreignDepositHome`：mfxqu001 home（`accountDatas`）
 * - `cardHome`：mccqu001 home（`creditCards`、應繳摘要）
 * - `unbilled`：mccqu004 querybill 的 `pendingbillData`（或含該鍵的整包）
 * - `bills`：mccqu003 querybill 的 `billData` 陣列，由新到舊；元素可為 billData 本身
 *   （自帶 billYear/billMonth）或 `{ billYear, billMonth, billData }` 標記包裝
 * - `loanHome`：mlnqu002 home（`detailList`）
 */
export type HncbApiPayloads = {
  depositHome?: ApiRecord;
  foreignDepositHome?: ApiRecord;
  cardHome?: ApiRecord;
  unbilled?: ApiRecord;
  bills?: ApiRecord[];
  loanHome?: ApiRecord;
};

type ApiRecord = Record<string, unknown>;
type ApiAccount = HncbData["bankAccounts"][number];
type ApiSnapshot = HncbData["bankBalanceSnapshots"][number];
type ApiTransaction = HncbData["bankTransactions"][number];
type ApiBill = HncbData["creditCardBills"][number];

/**
 * 解析 App API payload。raw 只放白名單遮罩欄位（末四碼、種類、金額），
 * 不放完整帳號／卡號。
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
    bankTransactions: dedupeBySourceId(bankTransactions),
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
  /** 有消費日但金額無法解析的明細列數；大於 0 時清單不完整。 */
  skippedRows: number;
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
  // 帳單由新到舊；最新一期就是無帳單時，不可拿更早的帳單當作本期應繳。
  let currentNoBill = false;
  for (const entry of payloads.bills ?? []) {
    const record = unwrapBillRecord(entry);
    if (!record || apiText(record.billType) === "2") continue;
    const parsed = parseApiBillRecord(record, false, now);
    if (parsed.noBill) {
      if (parsedBills.length === 0) currentNoBill = true;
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
    ? parseApiBillRecord(unbilledRecord, true, now)
    : undefined;
  if (unbilled?.creditLimit !== undefined) {
    creditLimit ??= unbilled.creditLimit;
  }
  // 未出帳明確存在（noBill、明細陣列或總額）且未被筆數上限截斷才算完整；
  // noBill 是完整空清單。payload 缺失、只有空物件或有明細列解析失敗不算完整。
  const cardUnbilledComplete = Boolean(
    unbilledUsable &&
    unbilled &&
    (unbilled.noBill ||
      unbilled.hasDetails ||
      unbilled.totalAmount !== undefined) &&
    unbilled.skippedRows === 0 &&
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

  // 剩餘應繳 = 當期應繳扣除已繳（最低 0）；沒有當期帳單時才用
  // mccqu001 首頁摘要，paymentInfoType 1/2（無需繳費／已完成繳費）視為 0。
  // 當期無帳單且摘要也沒有應繳金額時為 0。
  const currentBill = currentNoBill ? undefined : limitedBills[0];
  const homeStatement = parseApiAmount(cardHomeRecord.paymentAmount);
  const homePaid = parseApiAmount(cardHomeRecord.paidAmount);
  const paymentInfoType = apiText(cardHomeRecord.paymentInfoType);
  const statementAmount = currentBill
    ? (currentBill.statementAmount ?? netSpendSum(currentBill.transactions))
    : (homeStatement ?? (currentNoBill ? 0 : undefined));
  const paidAmount = currentBill ? currentBill.paidAmount : homePaid;
  const statementRemaining =
    !currentBill && (paymentInfoType === "1" || paymentInfoType === "2")
      ? 0
      : Math.max((statementAmount ?? 0) - (paidAmount ?? 0), 0);
  // 明細被截斷時以未出帳總額估負債；完整時以明細淨額為準。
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
): ParsedApiBill {
  const period = apiBillPeriod(record);
  // 未出帳消費晚於最近一期帳單，一律以同步當下的月份推年份。
  const anchor =
    period && !isUnbilled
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
    skippedRows: (details ?? []).filter(
      (detail) =>
        apiTxDate(detail, anchor) !== undefined &&
        apiCardAmount(detail) === undefined,
    ).length,
    transactions: details
      ? parseApiCardDetails(
          details,
          anchor,
          isUnbilled,
          // 生命週期段區分同一筆消費所在的清單：未出帳固定 unbilled，
          // 帳單帶期別。期別缺失時用 unknown，仍與未出帳區分。
          isUnbilled ? "unbilled" : `bill:${period || "unknown"}`,
        )
      : [],
  };
}

function apiCardAmount(detail: ApiRecord): number | undefined {
  return parseApiAmount(detail.txAmount ?? detail.amount);
}

function parseApiCardDetails(
  details: ApiRecord[],
  anchor: MonthAnchor,
  isUnbilled: boolean,
  lifecycle: string,
): ApiTransaction[] {
  const transactions: ApiTransaction[] = [];
  // sourceId 含生命週期段（unbilled／bill:<期別>）：同卡同日同額的兩筆
  // 消費分屬未出帳與帳單、或兩期帳單時不會撞號被 dedupe 刪掉一筆。
  // 序號在同一份清單的同卡同日同額同方向群組內從 0 遞增；退款固定加
  // :credit 區分方向。同一筆消費結帳後 ID 由 unbilled 段換成 bill 段，
  // 靠 card-unbilled-write 的 mergeAcrossIds 合併（只合併已離開本次
  // 未出帳清單的舊列進本次取得的帳單列）。舊網銀 v2 的
  // 列已由 migration 0096 轉換，同樣經此流程接到新交易。
  const occurrences = new Map<string, number>();

  for (const detail of details) {
    const bankAmount = apiCardAmount(detail);
    if (bankAmount === undefined || bankAmount === 0) continue;
    const authorizedAt = apiTxDate(detail, anchor);
    if (!authorizedAt) continue;
    // 沒有卡號的列（年費、繳款等）不可借用其他列的卡號：清單順序或主要卡
    // 改變時 ID 會跟著變，同一筆就會重複寫入。
    const cardLast4 = extractApiCardLast4(detail.cardNoMask ?? detail.cardNo);
    // 銀行正數為消費（存為負數），負數為繳款／退款（存為正數）。
    const amount = -bankAmount;
    const base = `hncb:card:tx:v3:${cardLast4 ?? "main"}:${authorizedAt}:${Math.abs(amount)}:${lifecycle}`;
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
      cardLast4,
      raw: {
        ...(isUnbilled ? { unbilled: true } : {}),
        cardLast4,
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
 * 連續空白（含全形空白、NBSP、tab）縮成一格並去頭尾。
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

/** 消費存為負數、繳款／退款存為正數；回傳扣除繳款與退款後的淨消費，最低為 0。 */
function netSpendSum(transactions: Array<Pick<BankTransaction, "amount">>) {
  const net = transactions.reduce(
    (sum, transaction) => sum - transaction.amount,
    0,
  );
  return net > 0 ? net : 0;
}

type MonthAnchor = { year: number; month: number };

/** 以台灣時間的年月為準；用 UTC 會讓每月 1 日 08:00 前的當日消費推成前一年。 */
function monthAnchorFromTimestamp(timestamp?: string): MonthAnchor {
  const date = timestamp ? new Date(timestamp) : new Date();
  const usable = Number.isNaN(date.getTime()) ? new Date() : date;
  const taipei = new Date(usable.getTime() + 8 * 60 * 60 * 1000);
  return { year: taipei.getUTCFullYear(), month: taipei.getUTCMonth() + 1 };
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
