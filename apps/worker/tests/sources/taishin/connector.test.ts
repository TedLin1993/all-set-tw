import {
  withBankItems,
  selectBankItems,
} from "../../../src/sources/bank-items";
import { describe, expect, it, vi } from "vitest";
import puppeteer, {
  type Browser,
  type Page,
  type HTTPRequest,
  type HTTPResponse,
} from "@cloudflare/puppeteer";
import {
  createTaishinConnector,
  fetchTaishinBankData,
  TaishinVerificationRequiredError,
  TaishinSyncStageError,
} from "../../../src/sources/taishin/connector";
import { TaishinDepositProtocolError } from "../../../src/sources/taishin/deposit-protocol";
import { safeErrorMessage } from "../../../src/features/sync/errors";
import {
  bankNow,
  depositRequest,
  emptyUnbilled,
  realtime,
  FX_ACCOUNT,
  fxOverview,
} from "./fixtures/bank-data";

type Request = {
  path: string;
  body: Record<string, unknown> | string;
  timeoutMs?: number;
};

describe("台新登入前復原", () => {
  it("驗證碼截圖不可見時最多準備三次，耗盡前不辨識或送出登入", async () => {
    const screenshotError = new Error(
      "Node is either not visible or not an HTMLElement",
    );
    const sessions = Array.from({ length: 3 }, (_, index) => {
      const image = {
        screenshot: vi.fn().mockRejectedValue(screenshotError),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
      const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        setViewport: vi.fn().mockResolvedValue(undefined),
        setUserAgent: vi.fn().mockResolvedValue(undefined),
        on: vi.fn(),
        off: vi.fn(),
        url: () =>
          "https://my.taishinbank.com.tw/TIBNetBank/svc/rwd/index.html",
        createCDPSession: vi
          .fn()
          .mockRejectedValue(new Error("CDP unavailable")),
        evaluate: vi
          .fn()
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce({
            userId: "user-id",
            account: "account",
            password: "password",
            captcha: "captcha",
          })
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce({ selector: "captcha-image", digitCount: 6 }),
        waitForFunction: vi.fn().mockResolvedValue({ dispose: vi.fn() }),
        $: vi.fn().mockResolvedValue(image),
        type: vi.fn(),
      };
      const browser = {
        pages: vi.fn().mockResolvedValue([page]),
        sessionId: () => `captcha-session-${index}`,
        once: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
      };
      return { browser, page, image };
    });
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const recognizeCaptcha = vi.fn();
    try {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(puppeteer, "limits").mockResolvedValue({
        allowedBrowserAcquisitions: 1,
        timeUntilNextAllowedBrowserAcquisition: 0,
        activeSessions: [],
        maxConcurrentSessions: 2,
      });
      const launch = vi.spyOn(puppeteer, "launch");
      for (const { browser } of sessions)
        launch.mockResolvedValueOnce(browser as unknown as Browser);
      const connector = createTaishinConnector(
        { fetch } as unknown as Fetcher,
        recognizeCaptcha,
      );
      await expect(
        connector.sync({
          userId: "A123456789",
          account: "synthetic-user",
          password: "synthetic-password",
        }),
      ).rejects.toMatchObject({
        name: "TaishinCaptchaUnavailableError",
        message: "台新圖形驗證碼尚未顯示或已更新，請稍後再試。",
        cause: screenshotError,
      });
      expect(launch).toHaveBeenCalledTimes(3);
      expect(recognizeCaptcha).not.toHaveBeenCalled();
      for (const { browser, page, image } of sessions) {
        expect(browser.close).toHaveBeenCalledOnce();
        expect(page.type).not.toHaveBeenCalled();
        expect(image.dispose).toHaveBeenCalledOnce();
      }
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("居留證號未設定外國／大陸身分時，不啟動瀏覽器並要求使用者設定身分別", async () => {
    const launch = vi.spyOn(puppeteer, "launch");
    const fetch = vi.fn();
    try {
      const connector = createTaishinConnector(
        { fetch } as unknown as Fetcher,
        vi.fn(),
      );
      for (const identityType of [undefined, "national"] as const) {
        await expect(
          connector.sync({
            userId: "A800000014",
            identityType,
            account: "synthetic-user",
            password: "synthetic-password",
          }),
        ).rejects.toMatchObject({
          name: "TaishinIdentityTypeRequiredError",
          message: expect.stringContaining("身分別"),
        });
      }
      expect(launch).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("選了外國身分但登入頁點不到身分選項時，在送出登入前停止", async () => {
    const image = {
      screenshot: vi.fn(),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      setViewport: vi.fn().mockResolvedValue(undefined),
      setUserAgent: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      off: vi.fn(),
      url: () => "https://my.taishinbank.com.tw/TIBNetBank/svc/rwd/index.html",
      createCDPSession: vi.fn().mockRejectedValue(new Error("CDP unavailable")),
      evaluate: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce({
        userId: "user-id",
        account: "account",
        password: "password",
        captcha: "captcha",
        identity: "unavailable",
      }),
      waitForFunction: vi.fn().mockResolvedValue({ dispose: vi.fn() }),
      $: vi.fn().mockResolvedValue(image),
      type: vi.fn(),
    };
    const browser = {
      pages: vi.fn().mockResolvedValue([page]),
      sessionId: () => "identity-session",
      once: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const recognizeCaptcha = vi.fn();
    try {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(puppeteer, "limits").mockResolvedValue({
        allowedBrowserAcquisitions: 1,
        timeUntilNextAllowedBrowserAcquisition: 0,
        activeSessions: [],
        maxConcurrentSessions: 2,
      });
      vi.spyOn(puppeteer, "launch").mockResolvedValueOnce(
        browser as unknown as Browser,
      );
      const connector = createTaishinConnector(
        { fetch } as unknown as Fetcher,
        recognizeCaptcha,
      );
      await expect(
        connector.sync({
          userId: "A800000014",
          identityType: "foreign",
          account: "synthetic-user",
          password: "synthetic-password",
        }),
      ).rejects.toMatchObject({
        name: "TaishinConnectionError",
        message: "台新登入頁身分別欄位結構已變更。",
      });
      // The fill step received the identity choice and nothing was submitted.
      expect(page.evaluate.mock.calls[1]?.[1]).toMatchObject({
        userId: "A800000014",
        identityType: "foreign",
      });
      expect(recognizeCaptcha).not.toHaveBeenCalled();
      expect(page.type).not.toHaveBeenCalled();
      expect(image.screenshot).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("台新驗證碼換圖與登入保護", () => {
  it.each([
    {
      name: "重複圖片再次官方換圖後仍相同就停止",
      images: [1, 1, 1],
      ocrAttempts: 1,
      message: "台新驗證碼換圖失敗，使用官方換圖後仍取得相同圖片，請稍後再試。",
      outcome: "captcha_unchanged",
    },
    {
      name: "較早辨識過的圖片重新出現時也停止",
      images: [1, 2, 1, 1],
      ocrAttempts: 2,
      message: "台新驗證碼換圖失敗，使用官方換圖後仍取得相同圖片，請稍後再試。",
      outcome: "captcha_unchanged",
    },
    {
      name: "換圖成功後才再辨識且保留六次上限",
      images: [1, 1, 2, 3, 4, 5, 6],
      ocrAttempts: 6,
      message:
        "台新驗證碼辨識已達 6 次上限（登入已送出 0 次），請改用人工驗證。",
      outcome: "ocr_invalid",
    },
  ])("$name；不重複辨識或送出登入", async (testCase) => {
    const { page, browser } = captchaSession(testCase.images);
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const recognizeCaptcha = vi.fn().mockResolvedValue(null);
    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(puppeteer, "limits").mockResolvedValue({
        allowedBrowserAcquisitions: 1,
        timeUntilNextAllowedBrowserAcquisition: 0,
        activeSessions: [],
        maxConcurrentSessions: 2,
      });
      vi.spyOn(puppeteer, "launch").mockResolvedValue(
        browser as unknown as Browser,
      );
      const connector = createTaishinConnector(
        { fetch } as unknown as Fetcher,
        recognizeCaptcha,
      );
      await expect(
        connector.sync({
          userId: "A123456789",
          account: "synthetic-user",
          password: "synthetic-password",
        }),
      ).rejects.toThrow(testCase.message);
      expect(recognizeCaptcha).toHaveBeenCalledTimes(testCase.ocrAttempts);
      const recognizedImages = recognizeCaptcha.mock.calls.map(
        ([bytes]) => new Uint8Array(bytes)[2],
      );
      expect(new Set(recognizedImages).size).toBe(testCase.ocrAttempts);
      expect(page.type).not.toHaveBeenCalled();
      expect(browser.close).toHaveBeenCalledOnce();
      const records = log.mock.calls.map(([value]) =>
        JSON.parse(String(value)),
      );
      const attempts = records.filter(
        (value) => value.event === "taishin_auto_login_attempt",
      );
      expect(attempts[0]).toMatchObject({
        imageChanged: null,
        imageWidth: 120,
        imageHeight: 36,
        imageByteLength: 3,
      });
      expect(attempts.at(-1)).toMatchObject({
        ocrAttempt: testCase.ocrAttempts,
        totalLoginRequests: 0,
        outcome: testCase.outcome,
        imageChanged: testCase.outcome !== "captcha_unchanged",
      });
      expect(attempts.some((attempt) => attempt.captchaRefreshes > 0)).toBe(
        true,
      );
      expect(page.goto).toHaveBeenCalledOnce();
      expect(JSON.stringify(records)).not.toMatch(
        /synthetic-|imageHash|captchaImage|[?&]TOKEN=|ECTOKEN/,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    "token_rejected",
    "wrong_image_token",
    "image_http_error",
    "image_changed",
  ] as const)(
    "換圖失敗（%s）時不再辨識或送出登入，並釋放 session",
    async (refreshFailure) => {
      const { page, browser } = captchaSession([1, 2], { refreshFailure });
      const recognizeCaptcha = vi.fn().mockResolvedValue(null);
      const fetch = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 200 }));
      try {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        mockCaptchaBrowser(browser);
        await expect(
          createTaishinConnector(
            { fetch } as unknown as Fetcher,
            recognizeCaptcha,
          ).sync({
            userId: "A123456789",
            account: "synthetic-user",
            password: "synthetic-password",
          }),
        ).rejects.toMatchObject({ name: "TaishinCaptchaUnavailableError" });
        expect(recognizeCaptcha).toHaveBeenCalledOnce();
        expect(page.type).not.toHaveBeenCalled();
        expect(page.goto).toHaveBeenCalledOnce();
        expect(browser.close).toHaveBeenCalledOnce();
        const records = log.mock.calls.map(([value]) =>
          JSON.parse(String(value)),
        );
        expect(
          records.find((value) => value.event === "taishin_captcha_refresh"),
        ).toMatchObject({
          tokenHttpStatus: 200,
          tokenResult: refreshFailure === "token_rejected" ? "ERROR" : "NORMAL",
        });
        expect(JSON.stringify(records)).not.toMatch(
          /synthetic-|[?&]TOKEN=|ECTOKEN/,
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.each([
    {
      detail: "圖形驗證碼錯誤",
      loginRequests: 3,
      error: "TaishinVerificationRequiredError",
    },
    {
      detail: "使用者密碼錯誤",
      loginRequests: 1,
      error: "TaishinCredentialRejectedError",
    },
    {
      detail: "請輸入身分證字號",
      loginRequests: 1,
      error: "TaishinLoginOutcomeUnknownError",
    },
  ])(
    "銀行回覆「$detail」後遵守登入請求上限與停止政策",
    async ({ detail, loginRequests, error }) => {
      const { page, browser } = captchaSession([1, 2, 3], {
        loginDetail: detail,
      });
      const recognizeCaptcha = vi.fn().mockResolvedValue("123456");
      const fetch = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 200 }));
      try {
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        mockCaptchaBrowser(browser);
        await expect(
          createTaishinConnector(
            { fetch } as unknown as Fetcher,
            recognizeCaptcha,
          ).sync({
            userId: "A123456789",
            account: "synthetic-user",
            password: "synthetic-password",
          }),
        ).rejects.toMatchObject({ name: error });
        expect(recognizeCaptcha).toHaveBeenCalledTimes(loginRequests);
        expect(page.type).toHaveBeenCalledTimes(loginRequests);
        expect(page.goto).toHaveBeenCalledOnce();
        expect(browser.close).toHaveBeenCalledOnce();
        const attempts = log.mock.calls
          .map(([value]) => JSON.parse(String(value)))
          .filter((value) => value.event === "taishin_auto_login_attempt");
        expect(attempts.at(-1)).toMatchObject({
          totalLoginRequests: loginRequests,
        });
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("登入 frame 在送出前被銀行替換時重開登入頁，不在舊 frame 送出登入", async () => {
    const { page, browser } = captchaSession([1, 2], {
      loginDetail: "使用者密碼錯誤",
    });
    const frame = Object.assign(page, { detached: false });
    frame.goto.mockImplementation(async () => {
      frame.detached = false;
    });
    frame.type.mockImplementationOnce(async () => {
      frame.detached = true;
      throw new Error("Attempted to use detached Frame 'synthetic-frame'.");
    });
    const recognizeCaptcha = vi.fn().mockResolvedValue("123456");
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      mockCaptchaBrowser(browser);
      await expect(
        createTaishinConnector(
          { fetch } as unknown as Fetcher,
          recognizeCaptcha,
        ).sync({
          userId: "A123456789",
          account: "synthetic-user",
          password: "synthetic-password",
        }),
      ).rejects.toMatchObject({ name: "TaishinCredentialRejectedError" });
      expect(page.goto).toHaveBeenCalledTimes(2);
      expect(page.type).toHaveBeenCalledTimes(2);
      const attempts = log.mock.calls
        .map(([value]) => JSON.parse(String(value)))
        .filter((value) => value.event === "taishin_auto_login_attempt");
      expect(
        attempts.map(({ outcome, totalLoginRequests }) => ({
          outcome,
          totalLoginRequests,
        })),
      ).toEqual([
        { outcome: "frame_detached", totalLoginRequests: 0 },
        { outcome: "credential_rejected", totalLoginRequests: 1 },
      ]);
      expect(browser.close).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

function mockCaptchaBrowser(
  browser: ReturnType<typeof captchaSession>["browser"],
) {
  vi.spyOn(puppeteer, "limits").mockResolvedValue({
    allowedBrowserAcquisitions: 1,
    timeUntilNextAllowedBrowserAcquisition: 0,
    activeSessions: [],
    maxConcurrentSessions: 2,
  });
  vi.spyOn(puppeteer, "launch").mockResolvedValue(
    browser as unknown as Browser,
  );
}

function captchaSession(
  images: number[],
  options: {
    refreshFailure?:
      | "token_rejected"
      | "wrong_image_token"
      | "image_http_error"
      | "image_changed";
    loginDetail?: string;
  } = {},
) {
  const origin = "https://my.taishinbank.com.tw";
  const tokenUrl = `${origin}/TIBNetBank/svc/web/login/getToken`;
  const imageUrl = `${origin}/TIBNetBank/svc/web/shuffle/NonSessionShuffle`;
  let source = `${imageUrl}?TOKEN=synthetic-token-0&ts=0`;
  let refreshes = 0;
  let tokenRequest: HTTPRequest;
  let submitPending = false;
  let loginSubmitted = false;
  const requestListeners = new Set<(request: HTTPRequest) => void>();
  const screenshot = vi.fn();
  for (const value of images)
    screenshot.mockResolvedValueOnce(new Uint8Array([0xff, 0xd8, value]));
  const image = {
    screenshot,
    evaluate: vi.fn(
      async () =>
        options.refreshFailure !== "image_changed" ||
        screenshot.mock.calls.length === 1,
    ),
    dispose: vi.fn(),
  };
  const request = (url: string) =>
    ({
      url: () => url,
      method: () => "POST",
      frame: () => page,
    }) as unknown as HTTPRequest;
  const response = (
    url: string,
    request: HTTPRequest,
    status = 200,
    payload?: unknown,
  ) =>
    ({
      url: () => url,
      request: () => request,
      status: () => status,
      ok: () => status === 200,
      json: async () => payload,
    }) as unknown as HTTPResponse;
  const page = {
    goto: vi.fn().mockResolvedValue(undefined),
    setViewport: vi.fn().mockResolvedValue(undefined),
    setUserAgent: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((event: string, listener: (request: HTTPRequest) => void) => {
      if (event === "request") requestListeners.add(listener);
    }),
    off: vi.fn((event: string, listener: (request: HTTPRequest) => void) => {
      if (event === "request") requestListeners.delete(listener);
    }),
    mainFrame: (): Page => page as unknown as Page,
    url: () => `${origin}/TIBNetBank/svc/rwd/index.html`,
    evaluate: vi.fn(
      async (
        _callback: unknown,
        input?:
          | string
          | {
              selector?: string;
              expectedSource?: string;
              userId?: string;
            },
      ) => {
        if (typeof input === "string") return source;
        if (input?.selector) {
          if (!("expectedSource" in input)) return undefined;
          return {
            selector: input.selector,
            source,
            digitCount: 6,
            width: 120,
            height: 36,
          };
        }
        if (input?.userId)
          return {
            userId: "user-id",
            account: "account",
            password: "password",
            captcha: "captcha",
          };
        if (submitPending) {
          submitPending = false;
          loginSubmitted = true;
          for (const listener of requestListeners)
            listener(request(`${origin}/TIBNetBank/svc/web/login/login`));
          return true;
        }
        return loginSubmitted ? options.loginDetail : false;
      },
    ),
    waitForFunction: vi.fn().mockResolvedValue({ dispose: vi.fn() }),
    waitForRequest: vi.fn(
      async (predicate: (value: HTTPRequest) => boolean) => {
        refreshes++;
        tokenRequest = request(tokenUrl);
        if (!predicate(tokenRequest))
          throw new Error("No token request matched");
        return tokenRequest;
      },
    ),
    waitForResponse: vi.fn(
      async (predicate: (value: HTTPResponse) => Promise<boolean>) => {
        const token = `synthetic-token-${refreshes}`;
        const freshSource = `${imageUrl}?TOKEN=${token}&ts=${refreshes}`;
        // A late response from an earlier request and an unrelated image must
        // never allow another OCR/login attempt.
        const candidates = [
          response(tokenUrl, request(tokenUrl), 200, {
            RESULT: "NORMAL",
            ECTOKEN: "synthetic-stale-token",
          }),
          response(tokenUrl, tokenRequest, 200, {
            RESULT:
              options.refreshFailure === "token_rejected" ? "ERROR" : "NORMAL",
            ECTOKEN: token,
          }),
          response(
            `${imageUrl}?TOKEN=synthetic-other-token`,
            request(imageUrl),
          ),
        ];
        if (options.refreshFailure !== "wrong_image_token")
          candidates.push(
            response(
              freshSource,
              request(freshSource),
              options.refreshFailure === "image_http_error" ? 503 : 200,
            ),
          );
        for (const candidate of candidates)
          if (await predicate(candidate)) {
            if (candidate.url() === freshSource) source = freshSource;
            return candidate;
          }
        throw new Error("No response matched before timeout");
      },
    ),
    $: vi.fn().mockResolvedValue(image),
    type: vi.fn(async () => {
      submitPending = true;
    }),
  };
  const browser = {
    pages: vi.fn().mockResolvedValue([page]),
    sessionId: () => "synthetic-captcha-session",
    once: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
  return { page, browser };
}

function responsePage(override: (request: Request) => unknown) {
  const evaluate = vi.fn(async (_callback: unknown, input: Request) => {
    let payload = override(input);
    if (payload === undefined) {
      if (input.path.endsWith("/queryRealTime")) payload = realtime;
      else if (input.path.endsWith("/qryUnposted")) payload = emptyUnbilled;
      else if (input.path.includes("/web4/"))
        payload = { error: null, value: {} };
      else payload = await depositRequest(input.path, input.body);
    }
    return {
      ok: true,
      status: 200,
      contentType: "application/json",
      text: JSON.stringify(payload),
      timedOut: false,
    };
  });
  return { page: { evaluate } as unknown as Page, evaluate };
}

describe("台新必要金融查詢", () => {
  it("外幣格式錯誤提供安全日誌與畫面摘要，並在取得信用卡前中止同步", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const group = fxOverview.data.FCS_ACCOUNT[0]!;
      const malformed = responsePage((input) =>
        input.path.endsWith("/getRB08000100Data")
          ? {
              error: null,
              data: {
                FCS_ACCOUNT: {
                  [FX_ACCOUNT]: {
                    ...group,
                    ACCOUNT_NAME: "synthetic-sensitive-name",
                    FCS_ACCOUNT_DETAIL: [
                      {
                        ...group.FCS_ACCOUNT_DETAIL[0],
                        CURRENCY_CODE: null,
                        BALANCE: "87654.32",
                        cookie: "synthetic-sensitive-cookie",
                      },
                    ],
                  },
                },
              },
            }
          : undefined,
      );
      const stages: string[] = [];
      const error = await fetchTaishinBankData(
        malformed.page,
        (stage) => stages.push(stage),
        bankNow,
      ).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(TaishinDepositProtocolError);
      expect(stages.at(-1)).toBe("fetch_deposit_accounts");
      expect(
        malformed.evaluate.mock.calls.some(([, input]) =>
          input.path.includes("/web4/"),
        ),
      ).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      const log = String(warn.mock.calls[0]![0]);
      expect(JSON.parse(log)).toEqual({
        event: "taishin_deposit_schema_validation_failed",
        connectorId: "taishin",
        endpoint: "getRB08000100Data",
        issues: [
          {
            path: "FCS_ACCOUNT[*].FCS_ACCOUNT_DETAIL[*].CURRENCY_CODE",
            code: "invalid_type",
            expected: "string",
            received: "null",
          },
        ],
        truncated: false,
      });
      const message = safeErrorMessage(
        new TaishinSyncStageError("fetch_deposit_accounts", error),
      );
      expect(message).toContain("取得存款帳戶");
      expect(message).toContain(
        "FCS_ACCOUNT[*].FCS_ACCOUNT_DETAIL[*].CURRENCY_CODE",
      );
      expect(message).toContain("預期 string，收到 null");
      for (const secret of [
        FX_ACCOUNT,
        "synthetic-sensitive-name",
        "87654.32",
        "synthetic-sensitive-cookie",
      ])
        expect(log + message).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  it("使用完整即時消費端點，無卡只略過信用卡，無查詢權限的存款帳戶改用總覽餘額", async () => {
    const successful = responsePage(() => undefined);
    const data = await fetchTaishinBankData(successful.page, () => {}, bankNow);
    expect(data.bankTransactions).toHaveLength(6);
    expect(
      data.bankTransactions.find((row) => row.status === "pending")?.amount,
    ).toBe(-252);
    // 查得到明細的帳戶不標示原因。
    expect(
      data.bankAccounts.map((row) => row.transactionsUnavailableReason),
    ).toEqual([undefined, undefined, undefined, undefined]);
    expect(
      successful.evaluate.mock.calls.some(([, input]) =>
        input.path.endsWith("/qryRealTime"),
      ),
    ).toBe(false);
    const noCard = responsePage((input) =>
      input.path.endsWith("/doXTPA")
        ? { error: "您尚未持有本行信用卡" }
        : undefined,
    );
    const deposits = await fetchTaishinBankData(noCard.page, () => {}, bankNow);
    expect(deposits.bankAccounts.map((row) => row.currency)).toEqual([
      "TWD",
      "USD",
      "JPY",
    ]);
    expect(deposits.bankTransactions).toHaveLength(5);
    // 實際證券交割戶查餘額的完整回應（只有 RESULT 與 ERRORMSG）。
    const noPermission = responsePage((input) =>
      input.path.endsWith("/web1/rb0101/query")
        ? { RESULT: "ERROR", ERRORMSG: "(EBF0015)無交易權限" }
        : undefined,
    );
    const overviewOnly = await fetchTaishinBankData(
      noPermission.page,
      () => {},
      bankNow,
    );
    // 只有無權限的帳戶標示原因，讓介面與 MCP 說明為何沒有交易明細。
    expect(
      overviewOnly.bankAccounts.map((row) => [
        row.accountType,
        row.currency,
        row.transactionsUnavailableReason,
      ]),
    ).toEqual([
      ["savings", "TWD", "no_permission"],
      ["savings", "USD", undefined],
      ["savings", "JPY", undefined],
      ["credit", "TWD", undefined],
    ]);
    const twdAccountId = overviewOnly.bankAccounts[0]!.sourceId;
    // 總覽只有帳戶餘額，可用餘額保持未知。
    expect(
      overviewOnly.bankBalanceSnapshots.find(
        (row) => row.accountId === twdAccountId,
      ),
    ).toMatchObject({ balance: 2000, availableBalance: undefined });
    expect(
      overviewOnly.bankTransactions.some(
        (row) => row.accountId === twdAccountId,
      ),
    ).toBe(false);
    expect(
      noPermission.evaluate.mock.calls.some(([, input]) =>
        input.path.endsWith("/web1/rb0102/query"),
      ),
    ).toBe(false);

    // 外幣端點回 EBF0015 的實際外層格式未確認（#376 只有錯誤文字），
    // 餘額與明細各用一種外層，兩種都要視為無查詢權限。
    const fxNoPermission = responsePage((input) =>
      input.path.endsWith("/getRB08000100QueryRealtimeBalance")
        ? { error: { message: "(EBF0015)客戶無此交易權限" }, data: null }
        : undefined,
    );
    const fxOverviewOnly = await fetchTaishinBankData(
      fxNoPermission.page,
      () => {},
      bankNow,
    );
    const fxAccounts = fxOverviewOnly.bankAccounts.filter(
      (row) => row.accountType === "savings" && row.currency !== "TWD",
    );
    expect(
      fxAccounts.map((row) => [
        row.currency,
        row.transactionsUnavailableReason,
      ]),
    ).toEqual([
      ["USD", "no_permission"],
      ["JPY", "no_permission"],
    ]);
    // 總覽 BALANCE 是活存餘額（不含定存的 ALL_BALANCE）。
    expect(
      fxOverviewOnly.bankBalanceSnapshots
        .filter((row) =>
          fxAccounts.some((acc) => acc.sourceId === row.accountId),
        )
        .map((row) => [row.currency, row.balance, row.availableBalance]),
    ).toEqual([
      ["USD", 125.25, undefined],
      ["JPY", 0, undefined],
    ]);
    expect(
      fxOverviewOnly.bankTransactions.some((row) => row.currency !== "TWD"),
    ).toBe(false);
    expect(
      fxNoPermission.evaluate.mock.calls.some(([, input]) =>
        input.path.endsWith("/getRB08020100ForeignTranDetail"),
      ),
    ).toBe(false);
    expect(fxOverviewOnly.bankAccounts.at(-1)?.accountType).toBe("credit");

    const fxDetailNoPermission = responsePage((input) =>
      input.path.endsWith("/getRB08020100ForeignTranDetail")
        ? { RESULT: "ERROR", ERRORMSG: "(EBF0015)客戶無此交易權限" }
        : undefined,
    );
    const fxBalanceOnly = await fetchTaishinBankData(
      fxDetailNoPermission.page,
      () => {},
      bankNow,
    );
    // 即時餘額查得到但明細無權限時，同樣標示該幣別只有餘額。
    expect(
      fxBalanceOnly.bankAccounts.map((row) => [
        row.accountType,
        row.currency,
        row.transactionsUnavailableReason,
      ]),
    ).toEqual([
      ["savings", "TWD", undefined],
      ["savings", "USD", "no_permission"],
      ["savings", "JPY", "no_permission"],
      ["credit", "TWD", undefined],
    ]);
    expect(
      fxBalanceOnly.bankTransactions.some((row) => row.currency !== "TWD"),
    ).toBe(false);
    expect(
      fxBalanceOnly.bankTransactions.filter(
        (row) => row.accountId === fxBalanceOnly.bankAccounts[0]!.sourceId,
      ),
    ).toHaveLength(3);

    // 其他錯誤仍使整次同步失敗，訊息保留可辨識的端點（不被長 token 遮罩吃掉）。
    const fxOtherError = responsePage((input) =>
      input.path.endsWith("/getRB08000100QueryRealtimeBalance")
        ? { error: { message: "(EBF9999)系統異常" }, data: null }
        : undefined,
    );
    const otherError = await fetchTaishinBankData(
      fxOtherError.page,
      () => {},
      bankNow,
    ).catch((error: unknown) => error);
    expect(safeErrorMessage(otherError)).toContain(
      "rb0800 QueryRealtimeBalance 回傳錯誤：(EBF9999)系統異常",
    );
  });

  it("帳單查詢使用較長的逾時，其他選擇性查詢維持原逾時（#417）", async () => {
    const page = responsePage(() => undefined);
    await fetchTaishinBankData(page.page, () => {}, bankNow);
    const timeoutOf = (suffix: string) =>
      page.evaluate.mock.calls
        .filter(([, input]) => input.path.endsWith(suffix))
        .map(([, input]) => input.timeoutMs);
    expect(timeoutOf("/rb0708rwd/init")).not.toHaveLength(0);
    expect(new Set(timeoutOf("/rb0708rwd/init"))).toEqual(new Set([15_000]));
    expect(timeoutOf("/rb0708rwd/doXTPA")).toEqual([4_000]);
    expect(timeoutOf("/rb0760/getCardOverviewData")).toEqual([4_000]);
  });

  it("即時消費忙碌重試耗盡且無法確認登入狀態時不能成功", async () => {
    const busy = responsePage((input) =>
      input.path.endsWith("/queryRealTime")
        ? { error: "系統忙碌，無法取得資料" }
        : undefined,
    );
    await expect(
      fetchTaishinBankData(busy.page, () => {}, bankNow),
    ).rejects.toThrow("系統忙碌");
    expect(
      busy.evaluate.mock.calls.filter(([, input]) =>
        input.path.endsWith("/queryRealTime"),
      ),
    ).toHaveLength(3);
  });

  it.each(["queryRealTime", "qryUnposted"])(
    "%s 忙碌但登入有效時保留完整存款，略過全部信用卡資料",
    async (endpoint) => {
      const busy = responsePage(({ path }) => {
        if (path.endsWith("/sessioncheck"))
          return { RESULT: "NORMAL", DBSESSIONID: "synthetic" };
        if (path.endsWith("/" + endpoint))
          return { error: "系統忙碌中，無法取得資料" };
      });
      const result = await fetchTaishinBankData(busy.page, () => {}, bankNow);
      const noCard = responsePage(({ path }) =>
        path.endsWith("/doXTPA")
          ? { error: "您尚未持有本行信用卡" }
          : undefined,
      );
      expect(result).toEqual(
        await fetchTaishinBankData(noCard.page, () => {}, bankNow),
      );
      expect(result.bankTransactions).toHaveLength(5);
      expect(result.bankBalanceSnapshots).toHaveLength(3);
      expect(result.creditCardBills).toEqual([]);
    },
  );

  it("台新同步區分查詢失敗、明確無卡及關閉信用卡，保留成功的帳戶明細", async () => {
    const run = (
      mock: ReturnType<typeof responsePage>,
      disabled: ("credit" | "deposit" | "foreign")[] = [],
    ) =>
      withBankItems("taishin", disabled, async () => {
        const result = await fetchTaishinBankData(mock.page, () => {}, bankNow);
        selectBankItems(result);
        return result;
      });
    const busy = responsePage(({ path }) =>
      path.endsWith("/sessioncheck")
        ? { RESULT: "NORMAL", DBSESSIONID: "synthetic" }
        : path.endsWith("/qryUnposted")
          ? { error: "系統忙碌中，無法取得資料" }
          : undefined,
    );
    await expect(run(busy)).rejects.toThrow(/部分成功.*存款.*信用卡/);
    const noCard = responsePage(({ path }) =>
      path.endsWith("/doXTPA") ? { error: "您尚未持有本行信用卡" } : undefined,
    );
    expect((await run(noCard)).bankTransactions).toHaveLength(5);
    const fallback = responsePage(({ path }) => {
      if (path.endsWith("/doXTPA")) return { error: "系統忙碌" };
      if (path.endsWith("/getCardOverviewData"))
        return { RESULT: "ERROR", ERRORMSG: "(ABC123)您尚未持有本行信用卡" };
    });
    expect((await run(fallback)).bankTransactions).toHaveLength(5);
    const unknown = responsePage(({ path }) =>
      path.endsWith("/init") ? { error: "系統忙碌" } : undefined,
    );
    await expect(run(unknown)).rejects.toThrow(
      /部分成功.*信用卡.*帳單查詢失敗/,
    );
    const empty = responsePage(({ path }) =>
      path.includes("/web4/") &&
      !path.endsWith("/qryUnposted") &&
      !path.endsWith("/queryRealTime")
        ? { value: {} }
        : path.endsWith("/queryRealTime")
          ? { value: { fmtRealTxListMap: [] } }
          : undefined,
    );
    await expect(run(empty)).rejects.toThrow(
      /部分成功.*信用卡.*無法確認是否持卡/,
    );
    const conflict = responsePage(({ path }) =>
      path.endsWith("/doXTPA")
        ? { value: { "001": { "OUT-CRLIMIT-PERM": "10000" } } }
        : path.endsWith("/getCardOverviewData")
          ? { error: "您尚未持有本行信用卡" }
          : undefined,
    );
    await expect(run(conflict)).rejects.toThrow(/部分成功.*信用卡/);
    const lateNoCard = responsePage(({ path }) =>
      path.endsWith("/doXTPA")
        ? { error: "系統忙碌" }
        : path.endsWith("/queryRealTime")
          ? { error: { message: "您尚未持有本行信用卡" } }
          : undefined,
    );
    expect((await run(lateNoCard)).bankTransactions).toHaveLength(5);
    const calls: string[] = [];
    const off = responsePage(({ path }) => {
      calls.push(path);
      return undefined;
    });
    expect((await run(off, ["credit"])).bankBalanceSnapshots).toHaveLength(3);
    expect(
      calls.some((path) => path.includes("/web4/") || path.endsWith("/doXTPA")),
    ).toBe(false);
  });
  it("沒有存款時仍回報卡片錯誤，驗證失效不得當成卡片忙碌", async () => {
    const empty = responsePage(({ path }) => {
      if (path.endsWith("/rb0100/query"))
        return { RESULT: "NORMAL", OUTPUTDATA: { SavingAccount: [] } };
      if (path.endsWith("/getRB08000100Data"))
        return { error: null, data: { FCS_ACCOUNT: [] } };
      if (path.endsWith("/sessioncheck")) return { DBSESSIONID: "synthetic" };
      if (path.endsWith("/qryUnposted")) return { error: "系統忙碌" };
    });
    await expect(
      fetchTaishinBankData(empty.page, () => {}, bankNow),
    ).rejects.toThrow("系統忙碌");
    const expired = responsePage(({ path }) =>
      path.endsWith("/qryUnposted")
        ? { error: "登入逾時，無法取得資料" }
        : undefined,
    );
    await expect(
      fetchTaishinBankData(expired.page, () => {}, bankNow),
    ).rejects.toBeInstanceOf(TaishinVerificationRequiredError);
  });

  it("必要未出帳缺少清單不能被可選帳單降級吞掉，途中 session 失效須重新登入", async () => {
    const malformed = responsePage((input) =>
      input.path.endsWith("/qryUnposted")
        ? { error: null, value: {} }
        : undefined,
    );
    await expect(
      fetchTaishinBankData(malformed.page, () => {}, bankNow),
    ).rejects.toThrow("未出帳消費回應缺少完整清單");
    const expired = responsePage((input) =>
      input.path.endsWith("/getRB08020100ForeignTranDetail")
        ? { RESULT: "RESUME", TARGET: "login" }
        : undefined,
    );
    await expect(
      fetchTaishinBankData(expired.page, () => {}, bankNow),
    ).rejects.toBeInstanceOf(TaishinVerificationRequiredError);
  });
});
