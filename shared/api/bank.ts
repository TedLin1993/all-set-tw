export type BankTransactionStatus = "pending" | "posted";

/**
 * 即時授權超過此天數仍未配對到入帳明細時，視為逾期未入帳（例如預授權金額不同、分期或取消），
 * 預設不計入收支但保留於活動清單。
 */
export const STALE_CARD_AUTHORIZATION_MAX_DAYS = 14;

/**
 * 帳戶沒有交易明細的原因。no_permission：網路銀行會員權限無法查詢此帳戶的明細，
 * 只同步餘額，因此沒有交易，也無法與其他帳戶配對互轉。
 */
export type BankAccountTransactionsUnavailableReason = "no_permission";

/** JSON returned by the bank API; nullable fields preserve the existing wire format. */
export interface BankAccountResponse {
  id: string;
  connectorId: string;
  sourceId: string;
  institutionName?: string | null;
  accountName?: string | null;
  accountType?: string | null;
  loanCategory?: "housing" | "personal" | "other" | null;
  loanInterestRate?: number | null;
  currency: string;
  bankCode?: string | null;
  accountLast4?: string | null;
  balance?: number | null;
  availableBalance?: number | null;
  paymentDueDate?: string | null;
  statementClosingDate?: string | null;
  asOfAt?: string | null;
  openedDate?: string | null;
  maturityDate?: string | null;
  loanPaymentAmount?: number | null;
  loanPaymentStatus?: "scheduled" | "collection_incomplete" | null;
  loanInstallmentsPaid?: number | null;
  loanInstallmentsTotal?: number | null;
  /** 帳戶沒有交易明細的原因；有明細時為 null。 */
  transactionsUnavailableReason?: BankAccountTransactionsUnavailableReason | null;
  /** 信用卡／貸款的扣款帳戶 ID；手動設定優先，其次為銀行提供且能唯一對應的存款帳戶。 */
  paymentAccountId?: string | null;
  /**
   * 扣款帳戶的來源；未設定時為 null。inferred 表示銀行未提供，
   * 依同銀行唯一的同幣別存款帳戶推測。
   */
  paymentAccountSource?: "manual" | "bank" | "inferred" | null;
  /**
   * 銀行頁面揭露的自動扣繳狀態；來源未提供時為 null。enabled 時附末四碼，
   * 以及唯一對應到的存款帳戶 ID（對不到時為 null，需手動指定）。
   */
  bankAutopay?: {
    status: "enabled" | "none";
    last4: string | null;
    accountId: string | null;
  } | null;
}

/** `PUT /api/bank/accounts/:id/payment-account`；null 表示明確不指定扣款帳戶。 */
export interface PaymentAccountInput {
  paymentAccountId: string | null;
}

/** 單筆交易備註的長度上限（去除前後空白後計算）。 */
export const BANK_TRANSACTION_NOTE_MAX_LENGTH = 500;

/** `PUT /api/bank/transactions/:transactionId/note`；空白內容表示清除備註。 */
export interface BankTransactionNoteInput {
  note: string;
}

export interface BankTransactionNoteResponse {
  note: string | null;
}

export interface BankTransactionResponse {
  id: string;
  connectorId: string;
  accountId: string;
  accountSourceId?: string | null;
  accountName?: string | null;
  institutionName?: string | null;
  accountType?: string | null;
  bankCode?: string | null;
  accountLast4?: string | null;
  sourceId: string;
  transferPeerId?: string | null;
  postedDate?: string | null;
  authorizedAt?: string | null;
  amount: number;
  currency: string;
  description?: string | null;
  counterparty?: string | null;
  status: BankTransactionStatus;
  /** 即時授權已超過等待天數仍未入帳（如加油預授權、分期或取消），預設不計入收支。 */
  stalePending?: boolean;
  calculationPreference?: number | null;
  excludedFromCalculation: boolean;
  /** 使用者為這筆交易寫的備註；沒有備註時為 null。 */
  note?: string | null;
  classification?: {
    categoryId: string;
    label: string;
    source:
      | "override"
      | "user_rule"
      | "system_rule"
      | "auto_transfer"
      | "auto_offset"
      | "auto_refund"
      | "ai"
      | "fallback";
    ruleId?: string;
    excludedFromCalculation?: boolean;
    /** A merchant refund that reduces its category's expense instead of counting as income. */
    refund?: boolean;
  };
}

export interface CreditCardBillResponse {
  id: string;
  connectorId: string;
  accountId: string;
  accountSourceId?: string | null;
  sourceId: string;
  billingPeriod: string;
  statementAmount?: number | null;
  minimumPayment?: number | null;
  paidAmount?: number | null;
  isPaid?: number | null;
  paymentDueDate?: string | null;
  statementClosingDate?: string | null;
  currency: string;
}

export interface BankDataResponse {
  accounts: BankAccountResponse[];
  transactions: BankTransactionResponse[];
}
