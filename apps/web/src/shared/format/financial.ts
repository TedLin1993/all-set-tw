import { moneyState } from "../state/money-visibility.svelte";

type CurrencyAmount = { currency: string; amount: number };
type ExchangeRate = { currency: string; rateTwd: number; updatedAt?: string };

export function formatCurrency(value: number, currency = "TWD") {
  if (moneyState.hidden) return "••••••";
  const sign = value < 0 ? "−" : "";
  const number = new Intl.NumberFormat("zh-TW", {
    maximumFractionDigits: currency === "TWD" ? 0 : 20,
  }).format(Math.abs(value));
  const symbols: Record<string, string> = {
    TWD: "NT$",
    USD: "US$",
    JPY: "JP¥",
    EUR: "€",
  };
  return `${sign}${symbols[currency] ?? `${currency} `}${number}`;
}

export function formatNumber(value: number) {
  return new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 0 }).format(
    value,
  );
}

/**
 * Sign for a net income or expense total shown as a magnitude. Refunds can
 * make a month's net expense negative, which is a net inflow.
 */
export function flowAmountSign(flow: "income" | "expense", value: number) {
  if (value === 0) return flow === "income" ? "+" : "−";
  return (flow === "expense") === value > 0 ? "−" : "+";
}

export function formatCompactTwd(value: number) {
  if (moneyState.hidden) return "••••";
  const abs = Math.abs(value);
  // Round before choosing the unit, so 99,996,000 is 1.0億 and not 10000萬.
  if (Math.round(abs / 10_000) >= 10_000)
    return `${(value / 100_000_000).toFixed(1)}億`;
  if (Math.round(abs) >= 10_000) return `${(value / 10_000).toFixed(0)}萬`;
  return formatNumber(Math.round(value));
}

export function formatDateTime(value?: string) {
  const date = parseValidDate(value);
  if (!date) return "";
  return new Intl.DateTimeFormat("zh-TW", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function formatDate(value?: string) {
  const date = parseValidDate(value);
  if (!date) return "";
  return new Intl.DateTimeFormat("zh-TW", { dateStyle: "short" }).format(date);
}

export function normalizeFinancialDate(value?: string) {
  if (!value) return "";
  const roc = value.match(/^0(\d{3})-(\d{2})-(\d{2})(.*)$/);
  if (!roc) return value;
  return `${Number(roc[1]) + 1911}-${roc[2]}-${roc[3]}${roc[4]}`;
}

export function parseValidDate(value?: string) {
  if (!value) return undefined;
  const normalized = normalizeFinancialDate(value);
  const date = new Date(normalized);
  if (!Number.isNaN(date.getTime())) return date;
  const prefix = normalized.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!prefix) return undefined;
  const fallback = new Date(
    Number(prefix[1]),
    Number(prefix[2]) - 1,
    Number(prefix[3]),
  );
  return Number.isNaN(fallback.getTime()) ? undefined : fallback;
}

const taipeiDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Taipei",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function todayStr(now: Date = new Date()) {
  return taipeiDateFormatter.format(now);
}

/** 距離下一個 Asia/Taipei 午夜的毫秒數；台灣無夏令時間，固定為 UTC+8。 */
export function msUntilTaipeiMidnight(now: Date = new Date()) {
  const taipeiMs = now.getTime() + TAIPEI_OFFSET_MS;
  const elapsed = ((taipeiMs % DAY_MS) + DAY_MS) % DAY_MS;
  return DAY_MS - elapsed;
}

/** 帳戶沒有名稱時的顯示；存款末碼已由 Worker 依 sourceId 整理進 `accountName`，前端不另行解析。 */
export function formatBankAccountName(account: {
  accountName?: string | null;
  sourceId?: string | null;
  accountSourceId?: string | null;
  accountType?: string | null;
}) {
  if (account.accountType === "credit")
    return (
      account.accountName ?? account.sourceId ?? account.accountSourceId ?? "-"
    );
  const sourceId = account.accountSourceId ?? account.sourceId ?? "";
  const name = account.accountName?.startsWith("末五碼 ")
    ? account.accountName.slice(4)
    : account.accountName;
  return name ?? sourceId ?? "-";
}

export function rateMap(rates: ExchangeRate[] | undefined) {
  return Object.fromEntries((rates ?? []).map((r) => [r.currency, r.rateTwd]));
}

export function missingExchangeRateCurrencies(
  amounts: ReadonlyArray<CurrencyAmount>,
  rates: Readonly<Record<string, number>>,
) {
  return [
    ...new Set(
      amounts
        .filter(
          ({ currency, amount }) =>
            amount > 0 && currency !== "TWD" && rates[currency] == null,
        )
        .map(({ currency }) => currency),
    ),
  ].sort();
}

/** 以台幣計的交易金額；外幣缺少合法匯率時回傳 undefined，與活動頁口徑一致。 */
export function transactionValueTwd(
  transaction: CurrencyAmount,
  rates: Readonly<Record<string, number>>,
): number | undefined {
  if (transaction.amount === 0) return 0;
  if (transaction.currency === "TWD") return transaction.amount;
  const rate = rates[transaction.currency];
  return rate != null && Number.isFinite(rate) && rate > 0
    ? transaction.amount * rate
    : undefined;
}
