import { z } from "zod";
import {
  buildCryptoHoldings,
  cryptoEdgeSuffix,
  cryptoEndpointLabel,
  parseCryptoAmount,
  type CryptoHoldings,
  type CryptoWalletBalance,
} from "../crypto-holdings";

/** OKX API 設定。三個欄位都由 Worker 加密保存。 */
export const okxConfigSchema = z.object({
  apiKey: z.string().min(1).max(256).optional(),
  apiSecret: z.string().min(1).max(256).optional(),
  passphrase: z.string().min(1).max(256).optional(),
});

export type OkxConfig = z.infer<typeof okxConfigSchema>;

export function parseOkxConfig(config: unknown): OkxConfig {
  return okxConfigSchema.parse(config);
}

/**
 * 金鑰、Passphrase、簽章、IP 白名單或環境不符的錯誤碼：50100 API 已凍結、
 * 50101 金鑰不屬於此環境、50105 Passphrase 錯誤、50110 IP 不在白名單、
 * 50111 API Key 無效、50113 簽章無效、50119 API Key 不存在。
 */
export const OKX_CREDENTIAL_ERROR_CODES = new Set([
  "50100",
  "50101",
  "50105",
  "50110",
  "50111",
  "50113",
  "50119",
]);

/** 50120：此 API Key 沒有該端點的權限；只在選用錢包視為未開通。 */
export const OKX_PERMISSION_ERROR_CODE = "50120";

export class OkxApiError extends Error {
  constructor(
    readonly endpoint: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(
      `OKX API 回應錯誤（${cryptoEndpointLabel(endpoint)}，HTTP ${status}${code === undefined ? "" : `，代碼 ${code}`}）`,
    );
    this.name = "OkxApiError";
  }
}

export class OkxCredentialError extends Error {
  constructor() {
    super(
      "OKX 拒絕此 API 金鑰：請確認 API Key、Secret Key 與 Passphrase 正確、已開啟讀取權限，且未限制 IP 白名單。",
    );
    this.name = "OkxCredentialError";
  }
}

/** OKX 前端拒絕連線（HTTP 403／451 且沒有 OKX 錯誤碼），與金鑰無關。 */
export class OkxAccessBlockedError extends Error {
  constructor(
    status: number,
    readonly edge?: string,
  ) {
    super(
      `OKX 拒絕了這次連線（HTTP ${status}${cryptoEdgeSuffix(edge)}），回應沒有 OKX API 的錯誤代碼，與 API 金鑰無關。請求由亞太與西歐的 Cloudflare Browser Run 代發，兩個區域都被拒絕時無法同步，請稍後再試。`,
    );
    this.name = "OkxAccessBlockedError";
  }
}

/**
 * `GET /api/v5/account/balance` 的逐幣明細；`eq` 已含未實現損益並扣除借款，
 * `cashBal` 只在入金、出金或劃轉時變動，用來偵測同步期間的劃轉。
 */
export type OkxTradingDetail = { ccy?: string; eq?: string; cashBal?: string };
export type OkxTradingAccount = {
  totalEq?: string;
  details?: OkxTradingDetail[];
};
/** `GET /api/v5/asset/balances`；`bal` 為含凍結的總額。 */
export type OkxFundingBalance = { ccy?: string; bal?: string };
/** `GET /api/v5/finance/savings/balance`（活期簡單賺幣）。 */
export type OkxSavingsBalance = { ccy?: string; amt?: string };
/** `GET /api/v5/market/tickers?instType=SPOT`。 */
export type OkxTicker = { instId?: string; last?: string };

export type OkxSnapshot = {
  trading: OkxTradingDetail[];
  /** 資金帳戶未開通或此 key 無權限時為 undefined。 */
  funding?: OkxFundingBalance[];
  /** 活期簡單賺幣未開通或此 key 無權限時為 undefined。 */
  savings?: OkxSavingsBalance[];
  tickers: OkxTicker[];
  usdtTwd: number;
};

/** 依序使用 `X-USDT`、`X-USDC × USDC-USDT`、`X-BTC × BTC-USDT`，再乘以 `usdttwd`。 */
export function createOkxTwdPricer(tickers: OkxTicker[], usdtTwd: number) {
  const prices = new Map<string, number>();
  for (const ticker of tickers) {
    const price = parseCryptoAmount(ticker.last);
    if (ticker.instId && price > 0) prices.set(ticker.instId, price);
  }
  const usdtPrice = (asset: string): number | undefined => {
    if (asset === "USDT") return 1;
    const direct = prices.get(`${asset}-USDT`);
    if (direct !== undefined) return direct;
    const usdc = prices.get("USDC-USDT");
    const viaUsdc = prices.get(`${asset}-USDC`);
    if (viaUsdc !== undefined && usdc !== undefined) return viaUsdc * usdc;
    const btc = prices.get("BTC-USDT");
    const viaBtc = prices.get(`${asset}-BTC`);
    if (viaBtc !== undefined && btc !== undefined) return viaBtc * btc;
    return undefined;
  };
  return (asset: string): number | undefined => {
    const price = usdtPrice(asset.toUpperCase());
    return price === undefined ? undefined : price * usdtTwd;
  };
}

export function okxWalletBalances(
  snapshot: Pick<OkxSnapshot, "trading" | "funding" | "savings">,
) {
  const balances: CryptoWalletBalance[] = [];
  for (const detail of snapshot.trading) {
    balances.push({
      asset: detail.ccy ?? "",
      wallet: "trading",
      quantity: parseCryptoAmount(detail.eq),
    });
  }
  for (const balance of snapshot.funding ?? []) {
    balances.push({
      asset: balance.ccy ?? "",
      wallet: "funding",
      quantity: parseCryptoAmount(balance.bal),
    });
  }
  for (const balance of snapshot.savings ?? []) {
    balances.push({
      asset: balance.ccy ?? "",
      wallet: "savings",
      quantity: parseCryptoAmount(balance.amt),
    });
  }
  return balances;
}

export function normalizeOkxHoldings(
  snapshot: OkxSnapshot,
  asOfDate: string,
): CryptoHoldings {
  return buildCryptoHoldings({
    exchangeName: "OKX",
    asOfDate,
    balances: okxWalletBalances(snapshot),
    priceTwd: createOkxTwdPricer(snapshot.tickers, snapshot.usdtTwd),
  });
}
