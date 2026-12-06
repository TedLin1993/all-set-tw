import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser, Page } from "@cloudflare/puppeteer";
import type { SinotradeVerificationChallenge } from "@taiwan-fin-hub/shared";
import {
  completeSinotradeLogin,
  fetchSinotradeSnapshot,
  prepareSinotradeLogin,
  signInSinotradeUnattended,
  verifySinotradeLogin,
  querySinotradeSavings,
  querySinotradeSavingsTrades,
  readSinotradeNewwebSession,
  readSinotradeSavingsOverview,
  SinotradeBrowserClosedError,
  SinotradeNetworkError,
} from "../../../src/sources/sinotrade/connector";
import { PageUnresponsiveError } from "../../../src/sources/sinotrade/login-form";
import { SinotradeServiceSuspendedError } from "../../../src/sources/sinotrade/protocol";
import {
  SINOTRADE_ORIGINS,
  SinotradeAuthenticationRequiredError,
  SinotradeConnectionError,
  SinotradeUnattendedLoginError,
  isSinotradeAuthenticationRequiredError,
} from "../../../src/sources/sinotrade/session-protocol";

const browserMocks = vi.hoisted(() => ({
  launch: vi.fn(),
  connect: vi.fn(),
  close: vi.fn(),
}));
vi.mock("../../../src/sources/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/sources/browser")>()),
  launchBrowserWithRetry: browserMocks.launch,
  connectBrowserWithCancellation: browserMocks.connect,
  closeBrowserSession: browserMocks.close,
}));

const loginMocks = vi.hoisted(() => ({
  credentials: vi.fn(),
  verification: vi.fn(),
}));
vi.mock(
  "../../../src/sources/sinotrade/login-form",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../src/sources/sinotrade/login-form")
    >()),
    acknowledgeOfficialDialogs: vi.fn(),
    submitSinotradeCredentials: loginMocks.credentials,
    submitSinotradeVerification: loginMocks.verification,
  }),
);

const credentials = { userId: "A000000000", password: "fixture-password" };
const challenge = (
  step: SinotradeVerificationChallenge["step"],
  message?: string,
): SinotradeVerificationChallenge => ({
  step,
  fields: [],
  actions: step === "certificate" ? ["confirm_certificate"] : [],
  ...(message ? { message } : {}),
});

const account = {
  brokerNo: "9999",
  brokerAccount: "0000001",
  market: "TW" as const,
};

function response(status: number, payload: unknown = {}) {
  return {
    url: () => `${SINOTRADE_ORIGINS.savings}/API_Account/GetOverviewData`,
    ok: () => status >= 200 && status < 300,
    status: () => status,
    text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
  };
}

function overviewPage(options?: {
  afterGoto?: string;
  navigationStatus?: number;
  responseStatus?: number;
}) {
  let currentUrl =
    options?.afterGoto ?? `${SINOTRADE_ORIGINS.savings}/Account/Overview`;
  const networkResponse = response(options?.responseStatus ?? 200, {
    Data: {
      ActsData: [
        {
          AccType: "S",
          Broker: account.brokerNo,
          Act: account.brokerAccount,
        },
      ],
    },
  });
  const page = {
    url: () => currentUrl,
    waitForResponse: vi.fn(
      async (predicate: (value: unknown) => Promise<boolean>) => {
        // 被導覽取消的回應讀不到內容：不論先後到達都略過，繼續等讀得到的回應。
        const cancelled = response(200);
        cancelled.text.mockRejectedValue(new Error("Could not load body"));
        if (await predicate(cancelled))
          throw new Error("unreadable response accepted");
        if (!(await predicate(networkResponse)))
          throw new Error("unexpected response");
        return networkResponse;
      },
    ),
    goto: vi.fn(async () => {
      currentUrl = options?.afterGoto ?? currentUrl;
      return { status: () => options?.navigationStatus ?? 200 };
    }),
    $: vi.fn().mockResolvedValue({}),
  } as unknown as Page;
  return page;
}

describe("永豐證券登入恢復與豐存股 origin 邊界", () => {
  it("豐存股成交紀錄：拒絕錯誤 origin，非成交頁或查詢失敗不當成沒有交易，401 視為未登入", async () => {
    const wrongOrigin = {
      url: () => "https://evil.invalid/Account/Overview",
      evaluate: vi.fn(),
    } as unknown as Page;
    await expect(
      querySinotradeSavingsTrades(
        wrongOrigin,
        account,
        "2000/01/01 ~ 2027/01/01",
      ),
    ).rejects.toThrow(/origin 不符/);
    expect(wrongOrigin.evaluate).not.toHaveBeenCalled();

    const pageWith = (result: unknown) =>
      ({
        url: () => `${SINOTRADE_ORIGINS.savings}/Account/Overview`,
        evaluate: vi.fn().mockResolvedValue(result),
      }) as unknown as Page;
    const range = "2000/01/01 ~ 2027/01/01";
    // 頁面可辨識但沒有成交表格：沒有交易，不是錯誤。
    const empty = pageWith({ status: 200, recognized: true, table: null });
    await expect(
      querySinotradeSavingsTrades(empty, account, range),
    ).resolves.toEqual([]);
    expect(empty.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      accountValue: account.brokerAccount,
      expectedOrigin: SINOTRADE_ORIGINS.savings,
      url: `${SINOTRADE_ORIGINS.savings}/Account/Transaction`,
      dateRange: range,
      timeoutMs: 20_000,
    });
    for (const result of [
      { status: 200, recognized: false, table: null },
      { status: 0 },
      { status: 500 },
    ])
      await expect(
        querySinotradeSavingsTrades(pageWith(result), account, range),
      ).rejects.toThrow(/成交紀錄查詢失敗/);
    await expect(
      querySinotradeSavingsTrades(pageWith({ status: 401 }), account, range),
    ).rejects.toBeInstanceOf(SinotradeAuthenticationRequiredError);
  });

  it("只有明確未登入錯誤才允許跨平台重新提交帳密", () => {
    expect(
      isSinotradeAuthenticationRequiredError(
        new SinotradeAuthenticationRequiredError(),
      ),
    ).toBe(true);
    expect(
      isSinotradeAuthenticationRequiredError(
        new SinotradeConnectionError("回應格式錯誤"),
      ),
    ).toBe(false);
    expect(isSinotradeAuthenticationRequiredError(new Error())).toBe(false);
  });

  it("新理財網沒有 token 視為未登入，帳戶資料格式錯誤則停止", async () => {
    const noToken = {
      evaluate: vi.fn().mockResolvedValue({ token: null, accounts: null }),
    } as unknown as Page;
    await expect(readSinotradeNewwebSession(noToken)).rejects.toBeInstanceOf(
      SinotradeAuthenticationRequiredError,
    );

    const malformed = {
      evaluate: vi.fn().mockResolvedValue({
        token: "fixture-token",
        accounts: "not-json",
      }),
    } as unknown as Page;
    await expect(readSinotradeNewwebSession(malformed)).rejects.toBeInstanceOf(
      SinotradeConnectionError,
    );
    await expect(
      readSinotradeNewwebSession(malformed),
    ).rejects.not.toBeInstanceOf(SinotradeAuthenticationRequiredError);
  });

  it("豐存股導向登入頁或 HTTP 401 才視為未登入，其他 HTTP 錯誤不重送帳密", async () => {
    await expect(
      readSinotradeSavingsOverview(
        overviewPage({ afterGoto: `${SINOTRADE_ORIGINS.savings}/Login` }),
      ),
    ).rejects.toBeInstanceOf(SinotradeAuthenticationRequiredError);

    await expect(
      readSinotradeSavingsOverview(overviewPage({ responseStatus: 401 })),
    ).rejects.toBeInstanceOf(SinotradeAuthenticationRequiredError);

    await expect(
      readSinotradeSavingsOverview(overviewPage({ responseStatus: 500 })),
    ).rejects.toBeInstanceOf(SinotradeConnectionError);
    await expect(
      readSinotradeSavingsOverview(overviewPage({ responseStatus: 500 })),
    ).rejects.not.toBeInstanceOf(SinotradeAuthenticationRequiredError);

    // 維護時所有頁面都轉到維護頁：屬官方暫停服務，不是未登入。
    await expect(
      readSinotradeSavingsOverview(
        overviewPage({
          afterGoto: `${SINOTRADE_ORIGINS.savings}/Main/Maintain`,
        }),
      ),
    ).rejects.toBeInstanceOf(SinotradeServiceSuspendedError);
  });

  it("豐存股查詢拒絕錯誤 origin，並傳入固定絕對 Asset URL", async () => {
    const wrongOrigin = {
      url: () => "https://evil.invalid/Account/Overview",
      $$eval: vi.fn(),
      evaluate: vi.fn(),
    } as unknown as Page;
    await expect(querySinotradeSavings(wrongOrigin, account)).rejects.toThrow(
      /origin 不符/,
    );
    expect(wrongOrigin.$$eval).not.toHaveBeenCalled();
    expect(wrongOrigin.evaluate).not.toHaveBeenCalled();

    const evaluate = vi.fn().mockResolvedValue({ status: 200, html: null });
    const page = {
      url: () => `${SINOTRADE_ORIGINS.savings}/Account/Overview`,
      $$eval: vi
        .fn()
        .mockResolvedValue([{ value: account.brokerAccount, label: "台股" }]),
      evaluate,
    } as unknown as Page;
    await expect(querySinotradeSavings(page, account)).rejects.toThrow(
      /庫存查詢失敗/,
    );
    expect(evaluate).toHaveBeenCalledWith(expect.any(Function), {
      accountValue: account.brokerAccount,
      expectedOrigin: SINOTRADE_ORIGINS.savings,
      url: `${SINOTRADE_ORIGINS.savings}/Account/Asset`,
      timeoutMs: 20_000,
    });
  });

  describe("同步時自動重新登入", () => {
    beforeEach(() => {
      loginMocks.credentials.mockReset();
      loginMocks.verification.mockReset();
      browserMocks.launch.mockReset();
      browserMocks.close.mockReset().mockResolvedValue(true);
    });
    const browser = {} as Browser;
    const storedState = {
      authenticated: true,
      cookies: [],
      localStorage: {},
      capturedAt: "2027-01-01T00:00:00.000Z",
    };
    const config = {
      ...credentials,
      webState: { newweb: storedState, savings: storedState },
    };
    const storedSession = {
      token: "fixture-token",
      accounts: JSON.stringify([
        {
          broker_id: account.brokerNo,
          account: account.brokerAccount,
          accttype: "S",
        },
      ]),
    };
    /**
     * 新理財網分頁：`evaluate` 依序回應清除舊 token、讀取登入狀態與官方 API。沒有給豐存股
     * 分頁時，新理財網確認完成、要開啟豐存股分頁就停止。
     */
    function newwebBrowser(evaluations: unknown[], savings?: Page) {
      const evaluate = vi.fn();
      for (const value of evaluations) evaluate.mockResolvedValueOnce(value);
      const page = {
        browser: () => fake,
        setUserAgent: vi.fn().mockResolvedValue(undefined),
        setViewport: vi.fn().mockResolvedValue(undefined),
        evaluateOnNewDocument: vi.fn().mockResolvedValue({ identifier: "1" }),
        removeScriptToEvaluateOnNewDocument: vi
          .fn()
          .mockResolvedValue(undefined),
        goto: vi.fn().mockResolvedValue(null),
        evaluate,
      };
      const fake = {
        userAgent: vi.fn().mockResolvedValue("HeadlessChrome/1"),
        on: vi.fn(),
        pages: vi.fn().mockResolvedValue([page]),
        newPage: vi
          .fn()
          .mockResolvedValueOnce(page)
          .mockImplementation(async () => {
            if (!savings) throw new Error("豐存股分頁");
            return savings;
          }),
      };
      browserMocks.launch.mockResolvedValue(fake);
      return page;
    }
    /** 豐存股分頁：登入與總覽確認通過，庫存查詢在這裡停止，只用來觀察之前的新理財網查詢。 */
    function savingsPage(options?: Parameters<typeof overviewPage>[0]) {
      return Object.assign(overviewPage(options), {
        browser: () => ({
          userAgent: vi.fn().mockResolvedValue("HeadlessChrome/1"),
          on: vi.fn(),
          pages: vi.fn().mockResolvedValue([]),
        }),
        setUserAgent: vi.fn().mockResolvedValue(undefined),
        setViewport: vi.fn().mockResolvedValue(undefined),
        evaluateOnNewDocument: vi.fn().mockResolvedValue({ identifier: "1" }),
        removeScriptToEvaluateOnNewDocument: vi
          .fn()
          .mockResolvedValue(undefined),
        evaluate: vi.fn().mockRejectedValue(new Error("豐存股庫存")),
      }) as unknown as Page;
    }
    const verified = { httpStatus: 200, payload: { success: "True" } };
    const unauthorized = { httpStatus: 401, payload: null };
    const emptyHoldings = {
      httpStatus: 200,
      payload: { success: "True", result: { unreal_sums: { unreal_sum: [] } } },
    };

    it("只送出帳密一次並載入已存憑證；生日、OTP、條款或被拒絕時停止，不寄送也不同意", async () => {
      loginMocks.credentials.mockResolvedValue(challenge("certificate"));
      loginMocks.verification.mockResolvedValue(challenge("ready"));
      await signInSinotradeUnattended(browser, "savings", credentials);
      expect(loginMocks.credentials).toHaveBeenCalledOnce();
      expect(loginMocks.verification.mock.calls).toEqual([
        [
          browser,
          "savings",
          { action: "confirm_certificate", values: {} },
          credentials,
        ],
      ]);

      for (const step of ["birthday", "otp", "terms", "blocked"] as const) {
        loginMocks.credentials.mockReset().mockResolvedValue(challenge(step));
        loginMocks.verification.mockReset();
        await expect(
          signInSinotradeUnattended(browser, "savings", credentials),
        ).rejects.toMatchObject({
          name: "SinotradeUnattendedLoginError",
          platform: "savings",
          step,
        });
        expect(loginMocks.credentials).toHaveBeenCalledOnce();
        expect(loginMocks.verification).not.toHaveBeenCalled();
      }

      // 載入憑證後官方仍要求 OTP：只做過確認憑證這一個動作。
      loginMocks.credentials
        .mockReset()
        .mockResolvedValue(challenge("certificate"));
      loginMocks.verification.mockReset().mockResolvedValue(challenge("otp"));
      const failure = await signInSinotradeUnattended(
        browser,
        "newweb",
        credentials,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SinotradeUnattendedLoginError);
      expect((failure as Error).message).toContain("新理財網");
      expect(
        (failure as SinotradeUnattendedLoginError).toSyncError(),
      ).toMatchObject({
        code: "SINOTRADE_CONNECTION_REQUIRED",
        needsUserAction: true,
      });
      expect(loginMocks.verification).toHaveBeenCalledOnce();
      expect(loginMocks.verification.mock.calls[0]![2]).toEqual({
        action: "confirm_certificate",
        values: {},
      });
    });

    it("每次同步先以已存帳密登入新理財網、再登入豐存股，各只送一次，確認登入後才查詢", async () => {
      const page = newwebBrowser(
        [
          undefined,
          { ...storedSession, token: "renewed-token" },
          verified,
          emptyHoldings,
        ],
        savingsPage(),
      );
      loginMocks.credentials.mockResolvedValue(challenge("ready"));
      await expect(
        fetchSinotradeSnapshot({ fetch: vi.fn() }, config),
      ).rejects.toThrow("豐存股庫存");
      expect(loginMocks.credentials.mock.calls.map((call) => call[1])).toEqual([
        "newweb",
        "savings",
      ]);
      expect(loginMocks.credentials.mock.calls[0]![2]).toBe(config);
      // 送出帳密前先移除保存的舊 token；確認與查詢都使用登入後的新 token。
      expect(page.evaluate).toHaveBeenCalledTimes(4);
      expect(page.evaluate.mock.calls[0]![1]).toBe(SINOTRADE_ORIGINS.newweb);
      for (const call of page.evaluate.mock.calls.slice(2))
        expect(call[1]).toMatchObject({ body: { token: "renewed-token" } });
      expect(browserMocks.launch).toHaveBeenCalledWith(expect.anything(), {
        keep_alive: 60_000,
      });
      expect(browserMocks.close).toHaveBeenCalledOnce();
    });

    it("豐存股維護時以官方暫停服務回報：不送豐存股帳密，也不標成未連線", async () => {
      newwebBrowser(
        [undefined, storedSession, verified],
        savingsPage({
          afterGoto: `${SINOTRADE_ORIGINS.savings}/Main/Maintain`,
        }),
      );
      loginMocks.credentials.mockResolvedValue(challenge("ready"));
      const failure = await fetchSinotradeSnapshot(
        { fetch: vi.fn() },
        config,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SinotradeServiceSuspendedError);
      expect(failure).not.toBeInstanceOf(SinotradeConnectionError);
      expect((failure as Error).message).toContain("豐存股系統維護中");
      expect(loginMocks.credentials.mock.calls.map((call) => call[1])).toEqual([
        "newweb",
      ]);
    });

    it("登入頁顯示官方暫停服務或系統維護對話框時，以暫停服務一般失敗回報，不標成未連線；其他官方錯誤仍標成未連線", async () => {
      loginMocks.credentials.mockResolvedValueOnce(
        challenge(
          "blocked",
          "永豐證券官方回應錯誤：配合證交所市場實況模擬測試，暫停服務。",
        ),
      );
      newwebBrowser([undefined]);
      const suspended = await fetchSinotradeSnapshot(
        { fetch: vi.fn() },
        config,
      ).catch((error: unknown) => error);
      expect(suspended).toBeInstanceOf(SinotradeServiceSuspendedError);
      expect(suspended).not.toBeInstanceOf(SinotradeConnectionError);
      expect(suspended).not.toBeInstanceOf(SinotradeUnattendedLoginError);
      expect((suspended as Error).message).toBe(
        new SinotradeServiceSuspendedError().message,
      );

      // 開始連線時遇到相同暫停服務對話框，也以暫停服務固定訊息回報並立即關閉 Browser。
      browserMocks.close.mockReset().mockResolvedValue(true);
      loginMocks.credentials.mockResolvedValueOnce(
        challenge("blocked", "永豐證券官方回應錯誤：系統維護中，請稍後再試。"),
      );
      newwebBrowser([undefined]);
      const prepareSuspended = await prepareSinotradeLogin(
        { fetch: vi.fn() },
        config,
        "newweb",
      ).catch((error: unknown) => error);
      expect(prepareSuspended).toBeInstanceOf(SinotradeServiceSuspendedError);
      expect(prepareSuspended).not.toBeInstanceOf(SinotradeConnectionError);
      expect(browserMocks.close).toHaveBeenCalledOnce();

      // 非暫停服務的官方登入錯誤（例如帳密被拒、驗章逾時）仍維持 SinotradeUnattendedLoginError。
      loginMocks.credentials.mockResolvedValueOnce(
        challenge("blocked", "永豐證券官方回應錯誤：密碼錯誤或驗章逾時"),
      );
      newwebBrowser([undefined]);
      await expect(
        fetchSinotradeSnapshot({ fetch: vi.fn() }, config),
      ).rejects.toMatchObject({
        name: "SinotradeUnattendedLoginError",
        platform: "newweb",
        step: "blocked",
      });
    });

    it("驗證步驟與完成連線切到第二平台時：暫停服務回報暫停服務並保留第一平台，非維護官方錯誤維持 pending", async () => {
      const pendingConfig = {
        ...config,
        browserSessionId: "fixture-browser",
        browserSessionExpiresAt: new Date(Date.now() + 300_000).toISOString(),
        loginPlatform: "newweb" as const,
      };
      const pendingBrowser = (otherPage?: Page) => {
        const currentPage = {
          url: () => `${SINOTRADE_ORIGINS.newweb}/newweb/home`,
          setUserAgent: vi.fn(async () => undefined),
          setViewport: vi.fn(async () => undefined),
          cookies: vi.fn(async () => []),
          evaluate: vi
            .fn()
            .mockResolvedValueOnce(storedSession)
            .mockResolvedValueOnce(verified)
            .mockResolvedValueOnce({ newweb_token: "token", acnts: "[]" }),
        } as unknown as Page;
        const browser = {
          sessionId: () => "fixture-browser",
          userAgent: vi.fn(async () => "HeadlessChrome/130.0"),
          on: vi.fn(),
          pages: vi.fn(async () => [currentPage]),
          newPage: vi.fn(async () => otherPage ?? currentPage),
          disconnect: vi.fn(async () => undefined),
        };
        browserMocks.connect.mockResolvedValueOnce(browser);
        return browser;
      };

      // 1. verifySinotradeLogin 遇到暫停服務對話框 → 拋出 SinotradeServiceSuspendedError。
      pendingBrowser();
      loginMocks.verification.mockResolvedValueOnce(
        challenge("blocked", "永豐證券官方回應錯誤：系統維護中，請稍後再試。"),
      );
      await expect(
        verifySinotradeLogin({ fetch: vi.fn() }, pendingConfig, {
          action: "confirm_certificate",
          values: {},
        }),
      ).rejects.toBeInstanceOf(SinotradeServiceSuspendedError);

      // 2. completeSinotradeLogin 第二平台遇到非維護官方錯誤 → 保留第一平台 webState 與 pending，不關閉 Browser。
      browserMocks.close.mockReset().mockResolvedValue(true);
      pendingBrowser(
        savingsPage({ afterGoto: `${SINOTRADE_ORIGINS.savings}/Login` }),
      );
      loginMocks.credentials.mockResolvedValueOnce(
        challenge("blocked", "永豐證券官方回應錯誤：驗章逾時"),
      );
      const nonMaintenance = await completeSinotradeLogin(
        { fetch: vi.fn() },
        pendingConfig,
      );
      expect(nonMaintenance.webState.newweb?.authenticated).toBe(true);
      expect(nonMaintenance.webState.savings?.authenticated).toBe(false);
      expect(nonMaintenance.pending).toMatchObject({
        platform: "savings",
        challenge: {
          step: "blocked",
          message: "永豐證券官方回應錯誤：驗章逾時",
        },
      });
      expect(nonMaintenance.suspended).toBeUndefined();
      expect(browserMocks.close).not.toHaveBeenCalled();

      // 3. completeSinotradeLogin 第二平台遇到暫停服務對話框 → 關閉 Browser，保存第一平台並還原第二平台原有的認證狀態。
      browserMocks.close.mockReset().mockResolvedValue(true);
      pendingBrowser(
        savingsPage({ afterGoto: `${SINOTRADE_ORIGINS.savings}/Login` }),
      );
      loginMocks.credentials.mockResolvedValueOnce(
        challenge("blocked", "永豐證券官方回應錯誤：系統維護中"),
      );
      const suspendedOther = await completeSinotradeLogin(
        { fetch: vi.fn() },
        pendingConfig,
      );
      expect(suspendedOther.webState.newweb?.authenticated).toBe(true);
      expect(suspendedOther.webState.savings?.authenticated).toBe(true);
      expect(suspendedOther.pending).toBeUndefined();
      expect(suspendedOther.suspended).toBeInstanceOf(
        SinotradeServiceSuspendedError,
      );
      expect(browserMocks.close).toHaveBeenCalledOnce();
    });

    it("登入後官方仍回應未登入時停止，不再送第二次帳密", async () => {
      for (const evaluations of [
        [undefined, storedSession, unauthorized],
        [undefined, { token: null, accounts: null }],
      ]) {
        loginMocks.credentials
          .mockReset()
          .mockResolvedValue(challenge("ready"));
        newwebBrowser(evaluations);
        await expect(
          fetchSinotradeSnapshot({ fetch: vi.fn() }, config),
        ).rejects.toMatchObject({
          name: "SinotradeUnattendedLoginError",
          platform: "newweb",
          step: "not_authenticated",
        });
        expect(loginMocks.credentials).toHaveBeenCalledOnce();
      }
    });

    it("登入確認通過後查詢才回應未登入時照原錯誤停止，不再送帳密也不標成未連線", async () => {
      newwebBrowser(
        [undefined, storedSession, verified, unauthorized],
        savingsPage(),
      );
      loginMocks.credentials.mockResolvedValue(challenge("ready"));
      const failure = await fetchSinotradeSnapshot(
        { fetch: vi.fn() },
        config,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(SinotradeAuthenticationRequiredError);
      expect(failure).not.toBeInstanceOf(SinotradeUnattendedLoginError);
      // 兩個平台各登入過一次，查詢失敗後不再送帳密。
      expect(loginMocks.credentials).toHaveBeenCalledTimes(2);
    });

    it("登入後的確認遇到權限、官方暫停服務或其他錯誤時不重送帳密", async () => {
      const suspended = {
        success: "False",
        errorType: "AccessError",
        errorCode: "None",
        result: { msg: "因配合證交所市場實況模擬測試，暫停服務。" },
      };
      const cases = [
        { httpStatus: 403, payload: null },
        { httpStatus: 500, payload: null },
        { httpStatus: 405, payload: suspended },
        // 同樣是 AccessError，但不是暫停服務的訊息時不猜測原因。
        {
          httpStatus: 405,
          payload: { ...suspended, result: { msg: "其他錯誤" } },
        },
      ];
      const failures: unknown[] = [];
      for (const apiResponse of cases) {
        loginMocks.credentials
          .mockReset()
          .mockResolvedValue(challenge("ready"));
        newwebBrowser([undefined, storedSession, apiResponse]);
        const failure = await fetchSinotradeSnapshot(
          { fetch: vi.fn() },
          config,
        ).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(SinotradeUnattendedLoginError);
        expect(loginMocks.credentials).toHaveBeenCalledOnce();
        failures.push(failure);
      }
      // 暫停服務不是登入問題，不要求重新連線；以固定訊息說明，不帶官方訊息原文。
      expect(failures[2]).toBeInstanceOf(SinotradeServiceSuspendedError);
      expect(failures[2]).not.toBeInstanceOf(SinotradeConnectionError);
      expect((failures[2] as Error).message).toBe(
        new SinotradeServiceSuspendedError().message,
      );
      expect(failures[3]).not.toBeInstanceOf(SinotradeServiceSuspendedError);
      expect((failures[3] as Error).message).toContain("HTTP 405");
    });

    it("同步登入遇到瀏覽器分頁中斷或無回應時，轉成一般同步失敗並記錄步驟，不標記未連線", async () => {
      const targetClosed = Object.assign(
        new Error("Protocol error (Runtime.callFunctionOn): Target closed"),
        { name: "TargetCloseError" },
      );
      const unresponsive = new PageUnresponsiveError();
      for (const { arrange, errorName } of [
        {
          arrange: () =>
            loginMocks.credentials.mockRejectedValueOnce(targetClosed),
          errorName: "TargetCloseError",
        },
        {
          arrange: () =>
            loginMocks.credentials.mockRejectedValueOnce(unresponsive),
          errorName: "PageUnresponsiveError",
        },
        // 送出帳密後讀不到官方步驟（頁面沒有回應或仍在切換）：不是官方要求驗證或拒絕登入。
        {
          arrange: () =>
            loginMocks.credentials.mockResolvedValueOnce(
              challenge("blocked", unresponsive.message),
            ),
          errorName: "PageUnresponsiveError",
        },
        {
          arrange: () =>
            loginMocks.credentials.mockResolvedValueOnce(
              challenge(
                "blocked",
                "官方頁面仍在切換，請稍後按「更新驗證狀態」。",
              ),
            ),
          errorName: "PageUnresponsiveError",
        },
      ]) {
        loginMocks.credentials.mockReset();
        arrange();
        browserMocks.close.mockReset().mockResolvedValue(true);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          newwebBrowser([undefined]);
          const failure = await fetchSinotradeSnapshot(
            { fetch: vi.fn() },
            config,
          ).catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(SinotradeBrowserClosedError);
          expect(failure).not.toBeInstanceOf(SinotradeConnectionError);
          expect(failure).not.toBeInstanceOf(SinotradeUnattendedLoginError);
          expect((failure as Error).cause).toMatchObject({ name: errorName });
          expect(browserMocks.close).toHaveBeenCalledOnce();
          const events = warn.mock.calls.map(([line]) =>
            JSON.parse(String(line)),
          );
          expect(events).toContainEqual(
            expect.objectContaining({
              event: "sinotrade_session_relogin_failed",
              platform: "newweb",
              phase: "credentials",
              errorName,
            }),
          );
          expect(events).toContainEqual(
            expect.objectContaining({
              event: "sinotrade_sync_failed",
              step: "newweb_login",
              errorName,
            }),
          );
        } finally {
          warn.mockRestore();
        }
      }
    });

    it("登入前開啟官方頁面遇到 net::ERR_CONNECTION_RESET 時重試一次；仍失敗則回報一般連線錯誤，不標成未連線", async () => {
      vi.useFakeTimers();
      try {
        // 1. 第一次導覽連線重設，重試一次成功即可繼續走登入流程。
        const recoveredPage = newwebBrowser(
          [undefined, storedSession, verified],
          savingsPage({
            afterGoto: `${SINOTRADE_ORIGINS.savings}/Main/Maintain`,
          }),
        );
        vi.mocked(recoveredPage.goto)
          .mockRejectedValueOnce(
            new Error(
              "net::ERR_CONNECTION_RESET at https://www.sinotrade.com.tw/newweb/SinoTrade_login/",
            ),
          )
          .mockResolvedValue(null);
        loginMocks.credentials.mockResolvedValueOnce(challenge("ready"));
        const recoveredSync = fetchSinotradeSnapshot(
          { fetch: vi.fn() },
          config,
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_000);
        const recoveredOutcome = await recoveredSync;
        expect(recoveredOutcome).toBeInstanceOf(SinotradeServiceSuspendedError);
        expect(recoveredPage.goto).toHaveBeenCalledTimes(3);

        // 2. 兩次導覽都連線重設：不送帳密、轉成 SinotradeNetworkError（非未連線），不外洩原始 net::ERR。
        loginMocks.credentials.mockReset();
        const failedPage = newwebBrowser([undefined]);
        vi.mocked(failedPage.goto).mockRejectedValue(
          new Error(
            "net::ERR_CONNECTION_RESET at https://www.sinotrade.com.tw/newweb/SinoTrade_login/",
          ),
        );
        const failedSync = fetchSinotradeSnapshot(
          { fetch: vi.fn() },
          config,
        ).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_000);
        const failure = await failedSync;
        expect(failure).toBeInstanceOf(SinotradeNetworkError);
        expect(failure).not.toBeInstanceOf(SinotradeConnectionError);
        expect(failure).not.toBeInstanceOf(SinotradeUnattendedLoginError);
        expect((failure as Error).message).toBe(
          "無法連線到永豐證券官方網站，請稍後再試。",
        );
        expect(failedPage.goto).toHaveBeenCalledTimes(2);
        expect(loginMocks.credentials).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("同步超過 120 秒即停止並關閉 Browser，不空耗 Browser Run 額度", async () => {
    vi.useFakeTimers();
    try {
      // The official page never answers: the step would otherwise wait for the global limit.
      const browser = { newPage: vi.fn(() => new Promise(() => undefined)) };
      browserMocks.launch.mockResolvedValue(browser);
      browserMocks.close.mockReset().mockResolvedValue(true);
      const state = {
        authenticated: true,
        cookies: [],
        localStorage: {},
        capturedAt: "2027-01-01T00:00:00.000Z",
      };
      const sync = fetchSinotradeSnapshot(
        { fetch: vi.fn() },
        { webState: { newweb: state, savings: state } },
      );
      const outcome = expect(sync).rejects.toThrow(/超過 120 秒/);
      await vi.advanceTimersByTimeAsync(119_000);
      expect(browserMocks.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await outcome;
      expect(browserMocks.close).toHaveBeenCalledOnce();
      expect(browserMocks.close).toHaveBeenCalledWith(
        expect.anything(),
        browser,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
