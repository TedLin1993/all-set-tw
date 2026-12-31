import { describe, expect, it, vi } from "vitest";
import {
  CryptoBrowserSession,
  cryptoEgressOrigin,
  type CryptoEgressRequest,
} from "../../src/sources/crypto-browser-egress";
import {
  CRYPTO_EGRESS_FALLBACK_DELAY_MS,
  handleCryptoEgressRequest,
  runWithCryptoEgressFallback,
  withCryptoBrowserFetcher,
} from "../../src/platform/crypto-browser-egress";
import {
  BINANCE_EGRESS_ORIGINS,
  fetchBinanceSnapshot,
} from "../../src/sources/binance/client";
import { BinanceRegionBlockedError } from "../../src/sources/binance/protocol";

type PageFetch = (request: CryptoEgressRequest) => {
  status: number;
  headers?: Record<string, string>;
  body: string;
};

/** 假的瀏覽器：記錄開頁與同源頁面，evaluate 交給 pageFetch 模擬頁面內的 fetch。 */
function fakeBrowser(pageFetch: PageFetch) {
  const gotos: string[] = [];
  const evaluated: CryptoEgressRequest[] = [];
  let newPages = 0;
  const listeners = new Map<string, () => void>();
  const browser = {
    once: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, listener);
      return browser;
    }),
    newPage: vi.fn(async () => {
      newPages += 1;
      return {
        goto: vi.fn(async (url: string) => {
          gotos.push(url);
          return null;
        }),
        evaluate: vi.fn(async (_fn: unknown, request: CryptoEgressRequest) => {
          evaluated.push(request);
          const result = pageFetch(request);
          return { headers: {}, ...result };
        }),
        close: vi.fn(async () => undefined),
      };
    }),
  };
  return {
    browser,
    gotos,
    evaluated,
    pageCount: () => newPages,
    disconnect: () => listeners.get("disconnected")?.(),
  };
}

function sessionWith(pageFetch: PageFetch) {
  const fake = fakeBrowser(pageFetch);
  const launch = vi.fn(async () => fake.browser as never);
  const close = vi.fn(async () => undefined);
  return {
    ...fake,
    launch,
    close,
    session: new CryptoBrowserSession({ launch, close }),
  };
}

/** 假的 Durable Object namespace：stub.fetch 直接交給 handleCryptoEgressRequest。 */
function fakeNamespace(session: CryptoBrowserSession) {
  const dispose = vi.fn(async () => undefined);
  const getByName = vi.fn(() => ({
    fetch: (input: string, init?: RequestInit) =>
      handleCryptoEgressRequest(
        new Request(input, init),
        () => session,
        dispose,
      ),
  }));
  return {
    namespace: { getByName } as unknown as DurableObjectNamespace,
    getByName,
    dispose,
  };
}

describe("加密貨幣交易所 Browser Run 代發", () => {
  it("只允許交易所 API 的 HTTPS origin", () => {
    expect(cryptoEgressOrigin("https://api.binance.com/api/v3/account")).toBe(
      "https://api.binance.com",
    );
    expect(cryptoEgressOrigin("https://max-api.maicoin.com/api/v3/x")).toBe(
      "https://max-api.maicoin.com",
    );
    for (const url of [
      "http://api.binance.com/api/v3/account",
      "https://api.binance.com:8443/api/v3/account",
      "https://user:pass@api.binance.com/api/v3/account",
      "https://example.com/api/v3/account",
      "not a url",
    ]) {
      expect(cryptoEgressOrigin(url)).toBeUndefined();
    }
  });

  it("頁面內 fetch 不跟隨轉址，也不帶瀏覽器憑證", async () => {
    const pageFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", pageFetch);
    try {
      const page = {
        goto: vi.fn(async () => null),
        // 實際執行傳入頁面的函式，檢查頁面內 fetch 的選項
        evaluate: vi.fn(
          async (
            fn: (input: unknown, forwarded: unknown) => unknown,
            ...args: [unknown, unknown]
          ) => fn(...args),
        ),
        close: vi.fn(async () => undefined),
      };
      const browser = { once: vi.fn(), newPage: vi.fn(async () => page) };
      const session = new CryptoBrowserSession({
        launch: async () => browser as never,
        close: async () => undefined,
      });
      await session.execute({
        url: "https://api.binance.com/api/v3/account",
        method: "GET",
        headers: { "x-mbx-apikey": "key" },
      });
      expect(pageFetch).toHaveBeenCalledWith(
        "https://api.binance.com/api/v3/account",
        expect.objectContaining({ redirect: "error", credentials: "omit" }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("端到端：先開好所有同源頁面再簽章，簽章標頭與 POST body 經物件送到頁面內 fetch", async () => {
    let pagesReadyAtFirstRequest: number | undefined;
    const { session, evaluated, gotos } = sessionWith((request) => {
      pagesReadyAtFirstRequest ??= gotos.length;
      const path = new URL(request.url).pathname;
      const body =
        path === "/api/v3/account"
          ? { balances: [{ asset: "BTC", free: "0.1", locked: "0" }] }
          : path === "/api/v3/ticker/price"
            ? [{ symbol: "BTCUSDT", price: "60000" }]
            : path === "/api/v3/ticker"
              ? { market: "usdttwd", last: "32" }
              : path.includes("simple-earn")
                ? { rows: [], total: 0 }
                : path === "/sapi/v1/asset/get-funding-asset" ||
                    path === "/sapi/v1/asset/wallet/balance"
                  ? []
                  : { assets: [] };
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      };
    });
    const { namespace, dispose } = fakeNamespace(session);
    const snapshot = await withCryptoBrowserFetcher(
      namespace,
      "binance",
      "apac",
      BINANCE_EGRESS_ORIGINS,
      (fetcher) =>
        fetchBinanceSnapshot({
          apiKey: "test-api-key",
          apiSecret: "test-api-secret",
          fetcher,
          now: () => 1_700_000_000_000,
        }),
    );
    expect(snapshot.usdtTwd).toBe(32);
    // api、fapi、dapi 與 MAX（usdttwd）在第一個請求前都已開好
    expect(pagesReadyAtFirstRequest).toBe(4);
    expect(dispose).toHaveBeenCalledTimes(1);
    const funding = evaluated.find((request) =>
      request.url.endsWith("/sapi/v1/asset/get-funding-asset"),
    );
    expect(funding).toMatchObject({
      method: "POST",
      headers: {
        "x-mbx-apikey": "test-api-key",
        "content-type": "application/x-www-form-urlencoded",
      },
    });
    expect(funding?.body).toMatch(
      /^recvWindow=10000&timestamp=1700000000000&signature=[0-9a-f]{64}$/,
    );
    for (const request of evaluated) {
      expect(JSON.stringify(request)).not.toContain("test-api-secret");
    }
  });

  it("亞太被地區封鎖時等待新瀏覽器額度後改用西歐；其他錯誤不換區域", async () => {
    const wait = vi.fn(async () => undefined);
    const run = vi.fn(async (location: string) => {
      if (location === "apac") throw new BinanceRegionBlockedError(451);
      return "weur-result";
    });
    const isBlocked = (error: unknown) =>
      error instanceof BinanceRegionBlockedError;
    expect(
      await runWithCryptoEgressFallback(run, isBlocked, {
        wait,
        log: () => undefined,
      }),
    ).toBe("weur-result");
    expect(run.mock.calls.map(([location]) => location)).toEqual([
      "apac",
      "weur",
    ]);
    expect(wait).toHaveBeenCalledWith(
      CRYPTO_EGRESS_FALLBACK_DELAY_MS,
      undefined,
    );

    const other = vi.fn(async () => {
      throw new Error("network down");
    });
    await expect(
      runWithCryptoEgressFallback(other, isBlocked, { wait }),
    ).rejects.toThrow("network down");
    expect(other).toHaveBeenCalledTimes(1);

    const both = vi.fn(async () => {
      throw new BinanceRegionBlockedError(451);
    });
    await expect(
      runWithCryptoEgressFallback(both, isBlocked, {
        wait,
        log: () => undefined,
      }),
    ).rejects.toBeInstanceOf(BinanceRegionBlockedError);
    expect(both).toHaveBeenCalledTimes(2);
  });
});
