import { NextbankApiClient } from "../../../src/sources/nextbank/api";
import { describe, expect, it } from "vitest";
import type { SyncErrorCode } from "@taiwan-fin-hub/shared";
import {
  classifySyncError,
  syncFailureInput,
} from "../../../src/features/sync/error-response";
import {
  ManualCaptchaRequiredError,
  NeedsUserActionError,
  NextbankCaptchaRequiredError,
  SyncAlreadyRunningError,
} from "../../../src/features/sync/errors";
import { runConnectorSync } from "../../../src/features/sync/registry";
import type { Env } from "../../../src/platform/env";
import { BrowserRunCapacityError } from "../../../src/sources/browser";
import {
  CathayOtpChannelRequiredError,
  CathayOtpInvalidError,
  CathayOtpRequiredError,
  CathayOtpSessionExpiredError,
  CathayVerificationRequiredError,
} from "../../../src/sources/cathaybk/connector";
import { CtbcVerificationRequiredError } from "../../../src/sources/ctbc/errors";
import {
  CtbcConnectionError,
  CtbcTwoStageRequiredError,
  CtbcVerificationExpiredError,
} from "../../../src/sources/ctbc/mobile-api";
import {
  FubonBrowserCapacityError,
  FubonOtpInvalidError,
  FubonOtpRequiredError,
} from "../../../src/sources/fubon/connector";
import {
  MegabankOtpInvalidError,
  MegabankOtpRequiredError,
} from "../../../src/sources/megabank/mobile-api";
import { RakutenBrowserCapacityError } from "../../../src/sources/rakuten/connector";
import {
  BANK_UNREACHABLE_HINT,
  nonJsonReason,
  safeTransportDetail,
} from "../../../src/sources/bank-error";
import { SinopacVerificationRequiredError } from "../../../src/sources/sinopac/verification-error";
import { TaishinConnectionError } from "../../../src/sources/taishin/connector";
import {
  TdccConnectionError,
  TdccOtpExpiredError,
  TdccVerificationRequiredError,
} from "../../../src/sources/tdcc/protocol";

type Expected = {
  status: number;
  code: SyncErrorCode;
  retryAfterSeconds?: number;
};

const device = {} as never;

// 前端依這些代碼接續 OTP、驗證碼與重試流程；分類分散在各來源錯誤類別，
// 這份對照確保 HTTP status、代碼與 Retry-After 不因重構而改變。
const cases: Array<[string, unknown, Expected]> = [
  [
    "sync already running",
    new SyncAlreadyRunningError("ctbc"),
    { status: 409, code: "SYNC_ALREADY_RUNNING" },
  ],
  ["unknown error", new Error("boom"), { status: 500, code: "SYNC_FAILED" }],
  ["non-error value", "boom", { status: 500, code: "SYNC_FAILED" }],
  [
    "bank verification",
    new SinopacVerificationRequiredError("x"),
    { status: 400, code: "USER_ACTION_REQUIRED" },
  ],
  [
    "tdcc otp expired",
    new TdccOtpExpiredError("x"),
    { status: 400, code: "USER_ACTION_REQUIRED" },
  ],
  [
    "needs user action",
    new NeedsUserActionError("x"),
    { status: 400, code: "USER_ACTION_REQUIRED" },
  ],
  [
    "manual captcha",
    new ManualCaptchaRequiredError("x"),
    { status: 400, code: "MANUAL_CAPTCHA_REQUIRED" },
  ],
  [
    "nextbank captcha",
    new NextbankCaptchaRequiredError("x"),
    { status: 400, code: "NEXTBANK_CAPTCHA_REQUIRED" },
  ],
  [
    "browser run capacity",
    new BrowserRunCapacityError("rate_limit", 20),
    { status: 429, code: "BROWSER_BUSY", retryAfterSeconds: 20 },
  ],
  [
    "ctbc app approval",
    new CtbcTwoStageRequiredError("app"),
    { status: 400, code: "CTBC_APP_APPROVAL_REQUIRED" },
  ],
  [
    "ctbc email otp",
    new CtbcTwoStageRequiredError("email"),
    { status: 400, code: "CTBC_EMAIL_OTP_REQUIRED" },
  ],
  [
    "ctbc expired",
    new CtbcVerificationExpiredError(),
    { status: 400, code: "CTBC_VERIFICATION_EXPIRED" },
  ],
  [
    "ctbc verification",
    new CtbcVerificationRequiredError("x"),
    { status: 400, code: "USER_ACTION_REQUIRED" },
  ],
  [
    "ctbc connection",
    new CtbcConnectionError("x"),
    { status: 502, code: "CTBC_CONNECTION_FAILED" },
  ],
  [
    "cathay channel",
    new CathayOtpChannelRequiredError("x", "s", "t"),
    { status: 400, code: "CATHAY_OTP_CHANNEL_REQUIRED" },
  ],
  [
    "cathay sms otp",
    new CathayOtpRequiredError("x", "sms"),
    { status: 400, code: "CATHAY_SMS_OTP_REQUIRED" },
  ],
  [
    "cathay email otp",
    new CathayOtpRequiredError("x", "email"),
    { status: 400, code: "CATHAY_EMAIL_OTP_REQUIRED" },
  ],
  [
    "cathay session expired",
    new CathayOtpSessionExpiredError(),
    { status: 400, code: "CATHAY_OTP_SESSION_EXPIRED" },
  ],
  [
    "cathay otp invalid",
    new CathayOtpInvalidError(),
    { status: 400, code: "CATHAY_OTP_INVALID" },
  ],
  [
    "cathay verification",
    new CathayVerificationRequiredError("x"),
    { status: 400, code: "USER_ACTION_REQUIRED" },
  ],
  [
    "tdcc sms otp",
    new TdccVerificationRequiredError("sms", true),
    { status: 400, code: "TDCC_SMS_OTP_REQUIRED" },
  ],
  [
    "tdcc email otp",
    new TdccVerificationRequiredError("email", false),
    { status: 400, code: "TDCC_EMAIL_OTP_REQUIRED" },
  ],
  [
    "tdcc connection",
    new TdccConnectionError("E1", "x"),
    { status: 400, code: "TDCC_CONNECTION_FAILED" },
  ],
  [
    "megabank otp",
    new MegabankOtpRequiredError("x", "p", "t", device),
    { status: 400, code: "MEGABANK_SMS_OTP_REQUIRED" },
  ],
  [
    "megabank otp invalid",
    new MegabankOtpInvalidError("x", "p", "t", device),
    { status: 400, code: "MEGABANK_OTP_INVALID" },
  ],
  [
    "fubon otp",
    new FubonOtpRequiredError("x", "s", "t"),
    { status: 400, code: "FUBON_OTP_REQUIRED" },
  ],
  [
    "fubon otp invalid",
    new FubonOtpInvalidError("x", "s", "t"),
    { status: 400, code: "FUBON_OTP_INVALID" },
  ],
  [
    "fubon busy",
    new FubonBrowserCapacityError("x", 3),
    { status: 429, code: "FUBON_BROWSER_BUSY", retryAfterSeconds: 3 },
  ],
];

describe("classifySyncError", () => {
  it.each(cases)("%s", (_label, error, expected) => {
    const { status, code, retryAfterSeconds } = classifySyncError(error);
    expect({ status, code, retryAfterSeconds }).toEqual(expected);
  });

  it("returns redacted messages for source errors", () => {
    expect(
      classifySyncError(
        new RakutenBrowserCapacityError(
          "樂天驗證碼正在產生中，請稍候再試。",
          3,
        ),
      ).message,
    ).toBe("樂天驗證碼正在產生中，請稍候再試。");
    expect(
      classifySyncError(
        new CtbcConnectionError("連線失敗 https://example.test/path?token=abc"),
      ).message,
    ).toBe("連線失敗 [URL]");
  });
});

// 同步結果狀態決定使用者是否需回來處理；needs_user_action 時保留 session 並提示接續。
const failureCases: Array<
  [string, unknown, "needs_user_action" | "failed", SyncErrorCode]
> = [
  [
    "needs user action",
    new NeedsUserActionError("x"),
    "needs_user_action",
    "USER_ACTION_REQUIRED",
  ],
  [
    "manual captcha",
    new ManualCaptchaRequiredError("x"),
    "needs_user_action",
    "MANUAL_CAPTCHA_REQUIRED",
  ],
  [
    "nextbank captcha",
    new NextbankCaptchaRequiredError("x"),
    "needs_user_action",
    "NEXTBANK_CAPTCHA_REQUIRED",
  ],
  [
    "ctbc verification",
    new CtbcVerificationRequiredError("x"),
    "needs_user_action",
    "USER_ACTION_REQUIRED",
  ],
  [
    "ctbc two stage",
    new CtbcTwoStageRequiredError("app"),
    "needs_user_action",
    "CTBC_APP_APPROVAL_REQUIRED",
  ],
  [
    "ctbc expired",
    new CtbcVerificationExpiredError(),
    "needs_user_action",
    "CTBC_VERIFICATION_EXPIRED",
  ],
  [
    "cathay verification",
    new CathayVerificationRequiredError("x"),
    "needs_user_action",
    "USER_ACTION_REQUIRED",
  ],
  [
    "cathay channel",
    new CathayOtpChannelRequiredError("x", "s", "t"),
    "needs_user_action",
    "CATHAY_OTP_CHANNEL_REQUIRED",
  ],
  [
    "cathay otp",
    new CathayOtpRequiredError("x", "sms"),
    "needs_user_action",
    "CATHAY_SMS_OTP_REQUIRED",
  ],
  [
    "cathay otp invalid",
    new CathayOtpInvalidError(),
    "needs_user_action",
    "CATHAY_OTP_INVALID",
  ],
  [
    "cathay session expired",
    new CathayOtpSessionExpiredError(),
    "needs_user_action",
    "CATHAY_OTP_SESSION_EXPIRED",
  ],
  [
    "tdcc verification",
    new TdccVerificationRequiredError("email", true),
    "needs_user_action",
    "TDCC_EMAIL_OTP_REQUIRED",
  ],
  [
    "tdcc otp expired",
    new TdccOtpExpiredError("x"),
    "needs_user_action",
    "USER_ACTION_REQUIRED",
  ],
  [
    "sinopac verification",
    new SinopacVerificationRequiredError("x"),
    "needs_user_action",
    "USER_ACTION_REQUIRED",
  ],
  [
    "megabank otp",
    new MegabankOtpRequiredError("x", "p", "t", device),
    "needs_user_action",
    "MEGABANK_SMS_OTP_REQUIRED",
  ],
  [
    "fubon otp invalid",
    new FubonOtpInvalidError("x", "s", "t"),
    "needs_user_action",
    "FUBON_OTP_INVALID",
  ],
  [
    "message fallback",
    new Error("OTP expired"),
    "needs_user_action",
    "SYNC_FAILED",
  ],
  [
    "source error message fallback",
    new CtbcConnectionError("requires user action"),
    "needs_user_action",
    "CTBC_CONNECTION_FAILED",
  ],
  [
    "browser run capacity",
    new BrowserRunCapacityError("daily_quota", 60),
    "failed",
    "BROWSER_BUSY",
  ],
  [
    "bank busy",
    new FubonBrowserCapacityError("x", 3),
    "failed",
    "FUBON_BROWSER_BUSY",
  ],
  [
    "connection",
    new TaishinConnectionError("x"),
    "failed",
    "TAISHIN_CONNECTION_FAILED",
  ],
  ["unknown", new Error("boom"), "failed", "SYNC_FAILED"],
  [
    "官方維護",
    new TaishinConnectionError("銀行登入頁顯示系統維護中。"),
    "failed",
    "SOURCE_MAINTENANCE",
  ],
  [
    "無法分辨維護與境外限制",
    new Error(`無法連線到銀行登入頁，${BANK_UNREACHABLE_HINT}。`),
    "failed",
    "SOURCE_UNREACHABLE",
  ],
  [
    "閘道錯誤不寫成維護",
    new Error("E.SUN request failed with HTTP 503"),
    "failed",
    "SOURCE_UNREACHABLE",
  ],
  [
    "集保的閘道錯誤格式",
    new TdccConnectionError("HTTP_503", "TDCC ePassbook request failed."),
    "failed",
    "SOURCE_UNREACHABLE",
  ],
  [
    "連線逾時",
    new TaishinConnectionError("銀行回報連線逾時（HTTP 500）"),
    "failed",
    "SOURCE_UNREACHABLE",
  ],
  [
    "底層原因含 verification 時仍是連不上",
    new CtbcConnectionError(
      "服務暫時無法連線（TLS certificate verification failed）。",
    ),
    "failed",
    "SOURCE_UNREACHABLE",
  ],
  [
    "需要使用者處理時保留原代碼",
    new SinopacVerificationRequiredError("系統維護中，請重新驗證"),
    "needs_user_action",
    "USER_ACTION_REQUIRED",
  ],
];

it("已停止服務的來源即使被排入排程也不連線，並提示承接的銀行", async () => {
  const error = await runConnectorSync({} as Env, "skbank", "scheduled").catch(
    (reason: unknown) => reason,
  );
  expect(syncFailureInput(error)).toMatchObject({
    status: "needs_user_action",
    errorCode: "USER_ACTION_REQUIRED",
    errorMessage: expect.stringContaining("台新銀行"),
  });
});

it("連線失敗附上去識別的底層原因", () => {
  expect(
    safeTransportDetail(
      new Error(
        "net::ERR_CONNECTION_RESET at https://bank.example/login?token=private",
      ),
    ),
  ).toBe("net::ERR_CONNECTION_RESET at [url]");
});

it.each([
  ["", "銀行回傳空白內容", "TAISHIN_CONNECTION_FAILED"],
  ["private", "銀行回傳的內容不是 JSON", "TAISHIN_CONNECTION_FAILED"],
  [
    "<html><title>網路銀行</title><body>系統維護中，請稍後再登入</body></html>",
    "銀行回傳系統維護或暫停服務網頁（網頁標題：網路銀行）",
    "SOURCE_MAINTENANCE",
  ],
  [
    "<html><title>Request Rejected</title><body>private</body></html>",
    `銀行回傳拒絕連線網頁，${BANK_UNREACHABLE_HINT}（網頁標題：Request Rejected）`,
    "SOURCE_UNREACHABLE",
  ],
  [
    '<html><title>登入</title><body>系統維護預告<input type="password"></body></html>',
    "銀行回傳網頁而不是資料（網頁標題：登入）",
    "TAISHIN_CONNECTION_FAILED",
  ],
])("應為 JSON 的回應說明實際收到的內容 %#", (text, reason, errorCode) => {
  expect(nonJsonReason(text)).toBe(reason);
  expect(syncFailureInput(new TaishinConnectionError(reason))).toMatchObject({
    status: "failed",
    errorCode,
  });
});

describe("syncFailureInput", () => {
  it.each(failureCases)("%s", (_label, error, status, errorCode) => {
    expect(syncFailureInput(error)).toMatchObject({ status, errorCode });
  });

  it("forces failed status when requested", () => {
    expect(
      syncFailureInput(new NeedsUserActionError("x"), { forceFailed: true }),
    ).toMatchObject({ status: "failed", errorCode: "USER_ACTION_REQUIRED" });
  });
});

it.each([
  [
    Response.json(
      { error: { errorMessage: "系統維護中，token=private" } },
      { status: 503 },
    ),
    "銀行回報系統正在維護（HTTP 503）",
  ],
  [
    Response.json({
      success: false,
      error: { errorCode: "UNKNOWN", errorMessage: "系統忙碌中，請稍後再試" },
    }),
    "銀行回報系統忙碌中",
  ],
  [new Response("private-password", { status: 502 }), "銀行回傳 HTTP 502"],
  [
    new Response("Forbidden", { status: 403 }),
    "無法取得銀行驗證碼，請稍後再試（HTTP 403）",
  ],
] as const)(
  "將來銀行保留銀行狀態且不外洩原始回應 %s",
  async (response, reason) => {
    const client = new NextbankApiClient({ fetcher: async () => response });
    await expect(client.prepareCaptcha()).rejects.toMatchObject({
      message: `將來銀行同步失敗，${reason}。`,
    });
  },
);
