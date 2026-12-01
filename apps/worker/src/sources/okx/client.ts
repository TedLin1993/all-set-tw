import { RestClient } from "okx-api";
import { cryptoEndpointLabel, responseEdgeLocation } from "../crypto-holdings";
import {
  MAX_API_BASE_URL,
  cryptoRequestSignal,
  fetchUsdtTwdRate,
  type CryptoFetch,
} from "../crypto-prices";
import { reportSyncProgress } from "../sync-progress";
import {
  OKX_CREDENTIAL_ERROR_CODES,
  OKX_PERMISSION_ERROR_CODE,
  OkxAccessBlockedError,
  OkxApiError,
  OkxCredentialError,
  type OkxFundingBalance,
  type OkxSavingsBalance,
  type OkxSnapshot,
  type OkxTicker,
  type OkxTradingAccount,
  type OkxTradingDetail,
} from "./protocol";

export const OKX_API_BASE_URL = "https://www.okx.com";
/** 一次同步會用到的 API origin（含 MAX 的 `usdttwd`），代發前先開好同源頁面。 */
export const OKX_EGRESS_ORIGINS = [OKX_API_BASE_URL, MAX_API_BASE_URL];
/**
 * 選用錢包回這些 HTTP status 且帶權限錯誤碼時，才視為未開通或無權限。
 * OKX 文件將 50120 定義為 HTTP 200，所以 200 也要列入。
 */
const UNAVAILABLE_WALLET_STATUSES = new Set([200, 400, 401, 403, 404]);
/** 同步期間偵測到交易帳戶劃轉時，最多重新擷取的次數。 */
const SNAPSHOT_ATTEMPTS = 2;

export type OkxClientOptions = {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  fetcher?: CryptoFetch;
  signal?: AbortSignal;
};

/** okx-api 拋出的未成功回應（`parse_exceptions: false`）。 */
type OkxRejected = {
  response: {
    status: number;
    data: unknown;
    headers?: Record<string, unknown>;
  };
};

function isOkxRejected(error: unknown): error is OkxRejected {
  return (
    typeof error === "object" &&
    error !== null &&
    "response" in error &&
    typeof (error as OkxRejected).response?.status === "number"
  );
}

/** 與 okx-api 簽章時相同的 query 字串（`key=value` 以 `&` 串接、不另外編碼）。 */
function signedQuery(params: Record<string, unknown>) {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join("&");
}

/**
 * 沒有 HTTP 回應的錯誤來自代發 fetcher（容量不足、逾時、網路），axios 的 fetch
 * adapter 會把它包成 AxiosError 並放在 `cause`。還原原本的錯誤，讓
 * `BrowserRunCapacityError` 等仍由 `sourceSyncErrorOf()` 分類（例如 `BROWSER_BUSY`）。
 */
function fetcherErrorOf(error: unknown) {
  if (
    error instanceof Error &&
    (error as { isAxiosError?: boolean }).isAxiosError === true &&
    error.cause !== undefined
  ) {
    return error.cause;
  }
  return error;
}

function edgeFromHeaders(headers: Record<string, unknown> | undefined) {
  const entries = Object.entries(headers ?? {}).map(
    ([key, value]) => [key, String(value)] as [string, string],
  );
  return responseEdgeLocation(new Response(null, { headers: entries }));
}

function createOkxClient(options: OkxClientOptions) {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  // okx-api 在 Worker 內完成 OK-ACCESS-* 簽章；第二個參數是 axios 設定，用內建的 fetch
  // adapter 把已簽章的請求交給 `fetcher`（Browser Run 代發），secret 不離開 Worker。
  const client = new RestClient(
    {
      apiKey: options.apiKey,
      apiSecret: options.apiSecret,
      apiPass: options.passphrase,
      parse_exceptions: false,
    },
    {
      adapter: "fetch",
      env: {
        // 逾時與取消和 Binance／MAX 一樣交給代發 fetcher（cryptoRequestSignal），
        // 拋出的錯誤因此與直接呼叫 fetcher 相同。
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          fetcher(input, {
            ...init,
            signal: cryptoRequestSignal(options.signal),
          }),
      },
      // workerd 不支援 axios 預設的 `cache: "default"`。
      fetchOptions: { cache: "no-store" },
      // query 必須與簽章字串完全一致；axios 預設的編碼會讓部分字元的簽章對不上（50113）。
      paramsSerializer: { serialize: signedQuery },
    },
  );

  /** 把 okx-api 的未成功回應轉成與 Binance／MAX 一致的錯誤類別。 */
  async function call<T>(endpoint: string, task: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await task();
    } catch (error) {
      if (!isOkxRejected(error)) throw fetcherErrorOf(error);
      const { status, data, headers } = error.response;
      const rawCode =
        data && typeof data === "object" && "code" in data
          ? String((data as { code: unknown }).code)
          : undefined;
      const code = rawCode && rawCode !== "0" ? rawCode : undefined;
      if ((status === 403 || status === 451) && code === undefined) {
        throw new OkxAccessBlockedError(status, edgeFromHeaders(headers));
      }
      if (code !== undefined && OKX_CREDENTIAL_ERROR_CODES.has(code)) {
        throw new OkxCredentialError();
      }
      if (status === 200 && (data === null || typeof data !== "object")) {
        // 成功狀態卻不是 JSON（例如 HTML 維護頁），不可當成沒有資產。
        throw new Error(
          `OKX ${cryptoEndpointLabel(endpoint)} 回應格式異常，無法同步`,
        );
      }
      throw new OkxApiError(endpoint, status, code);
    }
    return result;
  }

  /**
   * 選用錢包只有 50120 無權限時視為沒有該錢包；金鑰錯誤、限流、網路錯誤、
   * 5xx 與封鎖仍向上拋，避免把錢包當成空的而少算資產。
   */
  async function optional<T>(
    label: string,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await task();
    } catch (error) {
      if (
        error instanceof OkxApiError &&
        UNAVAILABLE_WALLET_STATUSES.has(error.status) &&
        error.code === OKX_PERMISSION_ERROR_CODE
      ) {
        console.warn(`[sync] okx: ${label} unavailable, counted as empty`);
        return undefined;
      }
      throw error;
    }
  }

  return {
    tradingAccount: () =>
      call("/api/v5/account/balance", () => client.getBalance()) as Promise<
        OkxTradingAccount[]
      >,
    fundingBalances: () =>
      optional("funding", () =>
        call("/api/v5/asset/balances", () => client.getBalances()),
      ) as Promise<OkxFundingBalance[] | undefined>,
    savingsBalances: () =>
      optional("savings", () =>
        call("/api/v5/finance/savings/balance", () =>
          client.getSavingBalance(),
        ),
      ) as Promise<OkxSavingsBalance[] | undefined>,
    spotTickers: () =>
      call("/api/v5/market/tickers", () =>
        client.getTickers({ instType: "SPOT" }),
      ) as Promise<OkxTicker[]>,
  };
}

/**
 * 回應格式異常時讓同步失敗並保留前一次快照，避免把錢包當成空的、
 * 或整批持倉寫成未估值而覆蓋當天快照。
 */
function requireArray<T>(value: unknown, endpoint: string): T[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `OKX ${cryptoEndpointLabel(endpoint)} 回應格式異常，無法同步`,
    );
  }
  return value as T[];
}

function optionalArray<T>(value: T[] | undefined, endpoint: string) {
  return value === undefined ? undefined : requireArray<T>(value, endpoint);
}

function tradingDetails(accounts: unknown) {
  return requireArray<OkxTradingAccount>(accounts, "account/balance").flatMap(
    (account) =>
      requireArray<OkxTradingDetail>(account?.details, "account/balance"),
  );
}

/** 以各幣 `cashBal` 比對兩次交易帳戶讀取；未實現損益變動不影響比對。 */
function cashBalanceKey(details: OkxTradingDetail[]) {
  return details
    .map((detail) => `${detail.ccy ?? ""}:${detail.cashBal ?? ""}`)
    .sort()
    .join("|");
}

/**
 * 先以必要的交易帳戶確認金鑰與地區可用，再平行取得其他錢包與報價。
 * 金鑰錯誤在任何錢包都讓同步失敗；其他端點的權限不足視為未開通。
 * 取得其他錢包後再讀一次交易帳戶，若現金餘額變動（同步期間劃轉），
 * 重新擷取整份快照，避免同一筆資產在兩個錢包重複計算。
 */
export async function fetchOkxSnapshot(
  options: OkxClientOptions,
): Promise<OkxSnapshot> {
  const client = createOkxClient(options);
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  let trading = tradingDetails(await client.tradingAccount());
  reportSyncProgress("fetching");
  for (let attempt = 1; ; attempt += 1) {
    const [funding, savings, tickers, usdtTwd] = await Promise.all([
      client.fundingBalances(),
      client.savingsBalances(),
      client.spotTickers(),
      fetchUsdtTwdRate(fetcher, options.signal),
    ]);
    const recheck = tradingDetails(await client.tradingAccount());
    if (cashBalanceKey(recheck) === cashBalanceKey(trading)) {
      return {
        trading: recheck,
        funding: optionalArray(funding, "asset/balances"),
        savings: optionalArray(savings, "savings/balance"),
        tickers: requireArray(tickers, "market/tickers"),
        usdtTwd,
      };
    }
    if (attempt >= SNAPSHOT_ATTEMPTS) {
      throw new Error("OKX 帳戶餘額在同步期間變動，請稍後再同步");
    }
    trading = recheck;
  }
}
