export interface ActivityItem {
  id: string;
  source: "bank" | "card" | "investment" | "invoice";
  date: string;
  /** Only true when the selected source value contains a reliable timestamp. */
  dateHasTime?: boolean;
  title: string;
  subtitle: string;
  searchText?: string;
  institutionName?: string;
  accountName?: string;
  accountId?: string;
  accountLast4?: string;
  merchant?: string;
  amount?: number;
  currency: string;
  category: string;
  categoryId?: string;
  classificationPattern?: string;
  classificationSource?:
    | "override"
    | "user_rule"
    | "system_rule"
    | "auto_transfer"
    | "auto_offset"
    | "auto_refund"
    | "ai"
    | "fallback";
  classificationRuleId?: string;
  transactionId?: string;
  /** 手動記錄的現金收支，可由使用者刪除。 */
  manual?: boolean;
  /** 使用者為銀行／信用卡交易寫的備註。 */
  note?: string;
  excludedFromCalculation?: boolean;
  /** 即時授權已超過等待天數仍未入帳，預設不計入收支。 */
  stalePending?: boolean;
  /** A merchant refund that reduces its category's expense. */
  refund?: boolean;
  invoiceId?: string;
  invoiceAmount?: number;
  matchedInvoiceLines?: Array<{
    description: string;
    quantity: number | null;
    unitPrice: number | null;
    /** 發票品項小計，可能已含折扣。 */
    amount: number;
  }>;
  /** 這筆銀行交易是交割款時，配對到的證券成交；該成交不再另列一筆投資活動。 */
  trade?: ActivityItemTrade;
  status: string;
}

export interface ActivityItemTrade {
  id: string;
  name: string;
  symbol?: string;
  /** 成交日，YYYY-MM-DD。 */
  date: string;
  /** 買賣別名稱，例如「買進」。 */
  side?: string;
  quantity?: number;
  price?: number;
}
