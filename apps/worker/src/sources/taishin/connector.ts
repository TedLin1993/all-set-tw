import { queryItem, confirmedNoCard, failedItem } from "../bank-items";
import type { SourceSyncError, SourceSyncErrorSource } from "../sync-error";
import type { SyncResult } from "../types";
import {
  BrowserRunCapacityError,
  launchBrowserWithRetry,
  connectBrowserWithCancellation,
  prepareBrowserLoginWithRetry,
  closeBrowserSession,
  type ReportBrowserLoginStage,
} from "../browser.js";
import puppeteer, {
  type Browser,
  type Frame,
  type Page,
  type HTTPRequest,
  type HTTPResponse,
} from "@cloudflare/puppeteer";
import { BANK_SYNC_MONTHS } from "../sync-window";
import { reportSyncProgress } from "../sync-progress";
import { isNoCreditCardMessage } from "../credit-card-status";
import {
  parseTaishinCreditCardData,
  isTaishinNoConsumption,
  taishinCardText,
  taishinRequiresIdentityType,
  type TaishinConfig,
  type TaishinCreditCardPayloads,
} from "./protocol";
import {
  fetchTaishinDeposits,
  TaishinDepositNoPermissionError,
  TaishinDepositProtocolError,
} from "./deposit-protocol";

const RWD_URL = "https://my.taishinbank.com.tw/TIBNetBank/svc/rwd/index.html";
const BANK_ORIGIN = "https://my.taishinbank.com.tw";
const API_ROOT = "/TIBNetBank/svc";
const SESSION_CHECK_PATH = `${API_ROOT}/web/common/sessioncheck`;
const SUMMARY_PATH = `${API_ROOT}/web4/rb0708rwd/doXTPA`;
const OVERVIEW_PATH = `${API_ROOT}/web4/rb0760/getCardOverviewData`;
const BILL_PATH = `${API_ROOT}/web4/rb0708rwd/init`;
const REALTIME_PATH = `${API_ROOT}/web4/rb0708rwd/queryRealTime`;
const UNBILLED_PATH = `${API_ROOT}/web4/rb0708rwd/qryUnposted`;
// Online banking may list a deposit account it cannot query, such as a
// securities settlement account or an account seen by a query-only member.
// The per-account balance and FX detail queries then answer EBF0015.
const DEPOSIT_NO_PERMISSION_PATHS = [
  `${API_ROOT}/web1/rb0101/query`,
  `${API_ROOT}/web2/rb0800/getRB08000100QueryRealtimeBalance`,
  `${API_ROOT}/web2/rb0802/getRB08020100ForeignTranDetail`,
];
export const TAISHIN_AUTO_LOGIN_ATTEMPTS = 3;
const TAISHIN_AUTO_OCR_ATTEMPTS = 6;
const CAPTCHA_KEEP_ALIVE_MS = 150_000;
const CAPTCHA_VALIDITY_MS = 120_000;
const CAPTCHA_IMAGE_TIMEOUT_MS = 10_000;
const CAPTCHA_IMAGE_SELECTOR = "img._field_item__verify-code";
const CAPTCHA_IMAGE_PATH = `${API_ROOT}/web/shuffle/NonSessionShuffle`;
const CAPTCHA_TOKEN_PATH = `${API_ROOT}/web/login/getToken`;
const LOGIN_RESULT_ATTEMPTS = 10;
const LOGIN_FRAME_ATTEMPTS = 3;
const LOGIN_RESULT_POLL_MS = 500;
const POST_LOGIN_PAGE_TIMEOUT_MS = 15_000;
const REQUIRED_API_TIMEOUT_MS = 8_000;
const OPTIONAL_API_TIMEOUT_MS = 4_000;
// RB0708 init builds a whole statement with its posted details and can take
// longer than the other optional queries. Aborting it early also leaves the
// bank busy, so the realtime query that follows answers 系統忙碌.
const BILL_API_TIMEOUT_MS = 15_000;
const REALTIME_RETRY_ATTEMPTS = 3;
const USER_AGENT =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UP1A.231105.003) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

type JsonRecord = Record<string, unknown>;
type BrowserPage = Page | Frame;
type SessionCheckDiagnostic = {
  result?: string;
  httpStatus?: number;
  isJson?: boolean;
  timedOut?: boolean;
  validJson?: boolean;
  hasApiError?: boolean;
  expired?: boolean;
  hasSessionId?: boolean;
  checkFailed?: boolean;
};
export type TaishinSyncStage =
  | "acquire_browser"
  | "initialize_browser_page"
  | "configure_browser_page"
  | "restore_session"
  | "login"
  | "dismiss_password_reminder"
  | "fetch_deposit_accounts"
  | "fetch_deposit_balances"
  | "fetch_deposit_transactions"
  | "fetch_realtime"
  | "fetch_unbilled"
  | "fetch_summary"
  | "fetch_current_bill"
  | "fetch_historical_bills"
  | "parse_payload"
  | "export_session";

const TAISHIN_SYNC_STAGE_LABELS: Record<TaishinSyncStage, string> = {
  acquire_browser: "啟動瀏覽器",
  initialize_browser_page: "初始化瀏覽器頁面",
  configure_browser_page: "設定瀏覽器頁面",
  restore_session: "還原登入 session",
  login: "登入台新網銀",
  dismiss_password_reminder: "關閉登入後密碼提醒",
  fetch_deposit_accounts: "取得存款帳戶",
  fetch_deposit_balances: "取得存款餘額",
  fetch_deposit_transactions: "取得存款交易",
  fetch_realtime: "取得即時消費",
  fetch_unbilled: "取得未出帳消費",
  fetch_summary: "取得信用卡摘要",
  fetch_current_bill: "取得本期帳單",
  fetch_historical_bills: "取得歷史帳單",
  parse_payload: "解析銀行資料",
  export_session: "保存登入 session",
};

export class TaishinVerificationRequiredError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string) {
    super(message);
    this.name = "TaishinVerificationRequiredError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "USER_ACTION_REQUIRED", needsUserAction: true };
  }
}

export class TaishinCredentialRejectedError extends TaishinVerificationRequiredError {
  constructor(message: string) {
    super(message);
    this.name = "TaishinCredentialRejectedError";
  }
}

export class TaishinCaptchaRejectedError extends TaishinVerificationRequiredError {
  constructor(message: string) {
    super(message);
    this.name = "TaishinCaptchaRejectedError";
  }
}

class TaishinLoginOutcomeUnknownError extends TaishinVerificationRequiredError {
  constructor(message: string) {
    super(message);
    this.name = "TaishinLoginOutcomeUnknownError";
  }
}

// 證號不是本國身分證格式（居留證、大陸證件）卻未設定外國／大陸身分時，
// 台新的表單只跳出「請點選身分。」而不會送出登入。
export class TaishinIdentityTypeRequiredError extends TaishinVerificationRequiredError {
  constructor() {
    super(
      "台新證號不是本國身分證格式，請在台新資料來源的「身分別」選擇外國身分（居留證）或大陸身分後再同步。",
    );
    this.name = "TaishinIdentityTypeRequiredError";
  }
}

export class TaishinConnectionError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(
    message: string,
    readonly sessionCookies?: string,
    readonly sessionCreatedAt?: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "TaishinConnectionError";
    if (cause !== undefined) this.cause = cause;
  }

  toSyncError(): SourceSyncError {
    return { status: 502, code: "TAISHIN_CONNECTION_FAILED" };
  }
}

export class TaishinSyncStageError extends TaishinConnectionError {
  constructor(
    readonly stage: TaishinSyncStage,
    cause: unknown,
    sessionCookies?: string,
    sessionCreatedAt?: string,
  ) {
    const detail = safeTaishinRuntimeMessage(cause);
    super(
      `台新同步在${TAISHIN_SYNC_STAGE_LABELS[stage]}階段失敗${detail ? `：${detail}` : "。"}`,
      sessionCookies,
      sessionCreatedAt,
      cause,
    );
    this.name = "TaishinSyncStageError";
  }
}

class TaishinCaptchaUnavailableError extends TaishinConnectionError {
  constructor(message: string, cause?: unknown) {
    super(message, undefined, undefined, cause);
    this.name = "TaishinCaptchaUnavailableError";
  }
}

// The bank can rebuild the login iframe at any time. Thrown only before a
// login request is submitted, so reopening the form never resends credentials.
class TaishinLoginFrameDetachedError extends TaishinCaptchaUnavailableError {
  constructor(cause?: unknown) {
    super("台新登入頁在登入前重新載入，請稍後再試。", cause);
    this.name = "TaishinLoginFrameDetachedError";
  }
}

class TaishinTransientConnectionError extends TaishinConnectionError {
  constructor(message: string) {
    super(message);
    this.name = "TaishinTransientConnectionError";
  }
}

export class TaishinBrowserCapacityError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(
    message: string,
    readonly retryAfterSeconds = 20,
  ) {
    super(message);
    this.name = "TaishinBrowserCapacityError";
  }

  toSyncError(): SourceSyncError {
    return {
      status: 429,
      code: "TAISHIN_BROWSER_BUSY",
      retryAfterSeconds: this.retryAfterSeconds,
    };
  }
}

export function createTaishinConnector(
  browser?: Fetcher,
  recognizeCaptcha?: (
    imageBytes: ArrayBuffer,
    digitCount: number,
  ) => Promise<string | null>,
) {
  return {
    id: "taishin" as const,
    name: "台新銀行",

    async sync(
      config: TaishinConfig,
      _cursor?: string,
    ): Promise<SyncResult<never>> {
      requireCredentials(config);
      if (!browser) throw new Error("台新銀行同步需要 BROWSER binding。");

      let stage: TaishinSyncStage = "acquire_browser";
      let browserInstance: Browser | undefined;
      let page: Page | undefined;
      let authenticated = false;
      try {
        let loggedIn = false;
        let reusedSessionFrame: BrowserPage | undefined;
        let initialCapture:
          Awaited<ReturnType<typeof openLoginAndCaptureCaptcha>> | undefined;
        let pageContext: BrowserPage;
        if (config.browserSessionId && config.captcha) {
          browserInstance = await acquireBrowser(
            browser,
            config.browserSessionId,
          );
          stage = "initialize_browser_page";
          const pages = await browserInstance.pages();
          page = pages[0] ?? (await browserInstance.newPage());
          // Reapplying mobile emulation reloads the preserved CAPTCHA form.
          stage = "login";
          if (
            !config.browserSessionExpiresAt ||
            new Date(config.browserSessionExpiresAt) <= new Date()
          ) {
            throw new TaishinVerificationRequiredError(
              "台新圖形驗證碼已逾時，請重新取得驗證碼。",
            );
          }
          assertCaptcha(config.captcha, config.captchaDigitCount ?? 6);
          pageContext = await findLoginFrame(page);
          try {
            await submitLogin(pageContext, config.captcha, "manual", page);
          } catch (error) {
            if (!(error instanceof TaishinLoginFrameDetachedError)) throw error;
            // The preserved form is gone, and so is the CAPTCHA the user read.
            throw new TaishinVerificationRequiredError(
              "台新登入頁已重新載入，請重新取得驗證碼。",
            );
          }
          loggedIn = true;
        } else {
          const prepared = await prepareBrowserLoginWithRetry({
            binding: browser,
            connectorId: "taishin",
            isRetryable: (error) =>
              error instanceof TaishinCaptchaUnavailableError,
            prepare: async (
              browser,
              observePage,
              signal,
              attempt,
              reportStage,
            ) => {
              stage = "initialize_browser_page";
              const pages = await browser.pages();
              const page = pages[0] ?? (await browser.newPage());
              observePage(page);
              stage = "configure_browser_page";
              reportStage("configure_page");
              await configurePage(page);
              let frame: BrowserPage = page;
              if (attempt === 1 && config.sessionCookies) {
                stage = "restore_session";
                reportStage("restore_session");
                await importCookies(page, config.sessionCookies);
                await page.goto(RWD_URL, {
                  waitUntil: "domcontentloaded",
                  timeout: 30_000,
                });
                frame = await findLoginFrame(page);
                if (await hasValidSession(frame)) {
                  reusedSessionFrame = frame;
                  return { page, frame, loggedIn: true, capture: undefined };
                }
              }
              signal.throwIfAborted();
              stage = "login";
              if (!recognizeCaptcha)
                throw new TaishinVerificationRequiredError(
                  "台新銀行 session 已失效，需要重新登入。",
                );
              frame = await openLoginAndFill(page, config, reportStage);
              if (await isLoggedIn(frame))
                return { page, frame, loggedIn: true, capture: undefined };
              reportStage("captcha");
              const captcha = await captureCaptcha(frame);
              return {
                page,
                frame,
                loggedIn: false,
                capture: { frame, captcha },
              };
            },
          });
          browserInstance = prepared.browser;
          page = prepared.value.page;
          pageContext = prepared.value.frame;
          loggedIn = prepared.value.loggedIn;
          initialCapture = prepared.value.capture;
        }

        if (!loggedIn) {
          stage = "login";
          if (!recognizeCaptcha) {
            throw new TaishinVerificationRequiredError(
              "台新銀行 session 已失效，需要重新登入。",
            );
          }
          pageContext = await loginWithOcr(
            page,
            config,
            recognizeCaptcha,
            initialCapture,
          );
        }
        authenticated = true;
        reportSyncProgress("fetching");
        stage = "dismiss_password_reminder";
        pageContext = await dismissPasswordReminder(page, reusedSessionFrame);

        let data;
        try {
          data = await fetchTaishinBankData(
            pageContext,
            (nextStage) => (stage = nextStage),
          );
        } catch (error) {
          if (
            !(error instanceof TaishinVerificationRequiredError) ||
            !recognizeCaptcha
          ) {
            throw error;
          }
          stage = "login";
          reportSyncProgress("login");
          pageContext = await loginWithOcr(page, config, recognizeCaptcha);
          authenticated = true;
          reportSyncProgress("fetching");
          stage = "dismiss_password_reminder";
          pageContext = await dismissPasswordReminder(page);
          data = await fetchTaishinBankData(
            pageContext,
            (nextStage) => (stage = nextStage),
          );
        }
        const now = new Date();
        stage = "export_session";
        return {
          records: [],
          ...data,
          cursor: JSON.stringify({
            sessionCookies: JSON.stringify(await page.cookies()),
            sessionCreatedAt: now.toISOString(),
            syncedAt: now.toISOString(),
          }),
        };
      } catch (error) {
        const normalized = normalizeTaishinSyncError(error, stage);
        if (
          authenticated &&
          normalized instanceof TaishinConnectionError &&
          page
        ) {
          const sessionCookies = await page
            .cookies()
            .then((cookies) => JSON.stringify(cookies))
            .catch(() => undefined);
          if (sessionCookies) {
            if (normalized instanceof TaishinSyncStageError) {
              throw new TaishinSyncStageError(
                normalized.stage,
                normalized.cause,
                sessionCookies,
                new Date().toISOString(),
              );
            }
            throw new TaishinConnectionError(
              normalized.message,
              sessionCookies,
              new Date().toISOString(),
              normalized.cause,
            );
          }
        }
        throw normalized;
      } finally {
        if (browserInstance)
          await closeTaishinBrowser(browserInstance, browser);
      }
    },
  };
}

export async function prepareTaishinCaptcha(
  browser: Fetcher | undefined,
  config: TaishinConfig,
) {
  requireCredentials(config);
  if (!browser) throw new Error("台新人工驗證需要 BROWSER binding。");

  const browserInstance = await acquireBrowser(
    browser,
    config.browserSessionId,
  );
  const pages = await browserInstance.pages();
  const page = pages[0] ?? (await browserInstance.newPage());
  let preserved = false;
  try {
    await configurePage(page);
    const { captcha } = await openLoginAndCaptureCaptcha(page, config);
    const sessionId = browserInstance.sessionId();
    await browserInstance.disconnect();
    preserved = true;
    return {
      browserSessionId: sessionId,
      browserSessionExpiresAt: new Date(
        Date.now() + CAPTCHA_VALIDITY_MS,
      ).toISOString(),
      captchaDigitCount: captcha.digitCount,
      captchaImage: `data:image/jpeg;base64,${bytesToBase64(captcha.bytes)}`,
    };
  } finally {
    if (!preserved) await closeTaishinBrowser(browserInstance, browser);
  }
}

async function loginWithOcr(
  page: Page,
  config: TaishinConfig,
  recognizeCaptcha: (
    imageBytes: ArrayBuffer,
    digitCount: number,
  ) => Promise<string | null>,
  initialCapture?: Awaited<ReturnType<typeof openLoginAndCaptureCaptcha>>,
) {
  let ocrAttempts = 0;
  let loginRequests = 0;
  let loginFrame: BrowserPage | undefined;
  let frameReopens = 0;
  const recognizedImageHashes = new Set<string>();
  while (
    ocrAttempts < TAISHIN_AUTO_OCR_ATTEMPTS &&
    loginRequests < TAISHIN_AUTO_LOGIN_ATTEMPTS
  ) {
    const startedAt = Date.now();
    const previousLoginRequests = loginRequests;
    let captchaValid = false;
    let outcome = "failed";
    let capture:
      Awaited<ReturnType<typeof openLoginAndCaptureCaptcha>> | undefined;
    let imageChanged: boolean | null = null;
    let captchaRefreshes = 0;
    let imageByteLength: number | undefined;
    try {
      if (loginFrame) {
        captchaRefreshes += 1;
        capture = {
          frame: loginFrame,
          captcha: await refreshCaptcha(page, loginFrame),
        };
      } else {
        capture =
          initialCapture ?? (await openLoginAndCaptureCaptcha(page, config));
      }
      initialCapture = undefined;
      loginFrame = capture.frame;
      let imageBytes = toArrayBuffer(capture.captcha.bytes);
      let imageHash = await captchaImageHash(imageBytes);
      imageByteLength = imageBytes.byteLength;
      if (recognizedImageHashes.size > 0) {
        imageChanged = !recognizedImageHashes.has(imageHash);
        if (!imageChanged) {
          captchaRefreshes += 1;
          capture = {
            frame: loginFrame,
            captcha: await refreshCaptcha(page, loginFrame),
          };
          imageBytes = toArrayBuffer(capture.captcha.bytes);
          imageHash = await captchaImageHash(imageBytes);
          imageByteLength = imageBytes.byteLength;
          imageChanged = !recognizedImageHashes.has(imageHash);
        }
        if (!imageChanged) {
          outcome = "captcha_unchanged";
          throw new TaishinCaptchaUnavailableError(
            "台新驗證碼換圖失敗，使用官方換圖後仍取得相同圖片，請稍後再試。",
          );
        }
      }
      recognizedImageHashes.add(imageHash);
      const { frame, captcha } = capture;
      ocrAttempts += 1;
      const answer = await recognizeCaptcha(imageBytes, captcha.digitCount);
      if (answer === null) {
        outcome = "ocr_invalid";
        continue;
      }
      assertCaptcha(answer, captcha.digitCount);
      captchaValid = true;
      await submitLogin(frame, answer, "automatic", page, () => {
        loginRequests += 1;
      });
      outcome = "success";
      return frame;
    } catch (error) {
      if (error instanceof TaishinCaptchaRejectedError) {
        outcome = captchaValid ? "captcha_rejected" : "ocr_invalid";
      } else if (
        error instanceof TaishinCaptchaUnavailableError &&
        (error instanceof TaishinLoginFrameDetachedError ||
          isFrameDetached(loginFrame)) &&
        frameReopens < LOGIN_FRAME_ATTEMPTS - 1
      ) {
        // Nothing was submitted on the replaced frame; reopen the login form.
        frameReopens += 1;
        loginFrame = undefined;
        outcome = "frame_detached";
      } else {
        if (error instanceof TaishinCredentialRejectedError) {
          outcome = "credential_rejected";
        } else if (error instanceof TaishinLoginOutcomeUnknownError) {
          outcome = "login_unknown";
        }
        throw error;
      }
    } finally {
      console.log(
        JSON.stringify({
          event: "taishin_auto_login_attempt",
          connectorId: "taishin",
          ocrAttempt: ocrAttempts,
          loginRequests: loginRequests - previousLoginRequests,
          totalLoginRequests: loginRequests,
          outcome,
          imageChanged,
          captchaRefreshes,
          imageWidth: capture?.captcha.width,
          imageHeight: capture?.captcha.height,
          imageByteLength,
          elapsedMs: Date.now() - startedAt,
        }),
      );
    }
  }
  throw new TaishinVerificationRequiredError(
    loginRequests >= TAISHIN_AUTO_LOGIN_ATTEMPTS
      ? `台新自動登入已送出 ${loginRequests} 次，驗證碼仍遭拒絕，請改用人工驗證。`
      : `台新驗證碼辨識已達 ${ocrAttempts} 次上限（登入已送出 ${loginRequests} 次），請改用人工驗證。`,
  );
}

class TaishinNoCreditCardError extends Error {}

// A balance of zero or an empty transaction list says nothing about card ownership.
function cardEvidence(value: unknown) {
  if (!isRecord(value) || !isRecord(value.value)) return false;
  const data = value.value;
  return (
    Object.values(data).some(
      (row) =>
        isRecord(row) &&
        (Number(row["OUT-CRLIMIT-PERM"]) > 0 ||
          Number(row["OUT-AVAIL-CREDIT"]) > 0 ||
          /^20\d{6}$/.test(String(row["OUT-DTE-LST-STMT"]))),
    ) ||
    (isRecord(data.carInfoList) && Object.keys(data.carInfoList).length > 0) ||
    (Array.isArray(data.fmtRealTxListMap) && data.fmtRealTxListMap.length > 0)
  );
}
function explicitNoCard(path: string, error: unknown) {
  if (
    ![
      SUMMARY_PATH,
      OVERVIEW_PATH,
      BILL_PATH,
      REALTIME_PATH,
      UNBILLED_PATH,
    ].includes(path)
  )
    return false;
  const message = isRecord(error) ? error.message : error;
  return (
    typeof message === "string" &&
    isNoCreditCardMessage(message.trim().replace(/^\([A-Z0-9]{4,20}\)\s*/, ""))
  );
}

export async function fetchTaishinBankData(
  page: BrowserPage,
  setStage: (stage: TaishinSyncStage) => void,
  now = new Date(),
) {
  const deposits = await fetchTaishinDeposits((path, body) => {
    setStage(
      path.includes("/rb0100/") || path.endsWith("/getRB08000100Data")
        ? "fetch_deposit_accounts"
        : path.includes("/rb0101/") ||
            path.endsWith("/getRB08000100QueryRealtimeBalance")
          ? "fetch_deposit_balances"
          : "fetch_deposit_transactions",
    );
    return postJson(page, path, body);
  }, now).catch((error: unknown) => {
    if (error instanceof TaishinDepositProtocolError && error.diagnostics) {
      console.warn(
        JSON.stringify({
          event: "taishin_deposit_schema_validation_failed",
          connectorId: "taishin",
          endpoint: "getRB08000100Data",
          issues: error.diagnostics.issues,
          truncated: error.diagnostics.truncated,
        }),
      );
    }
    throw error;
  });
  return queryItem(
    "credit",
    async () => {
      let payloads: TaishinCreditCardPayloads;
      try {
        payloads = await fetchCreditCardPayloads(page, setStage);
      } catch (error) {
        // An unavailable card endpoint does not establish that the user has no card.
        if (
          !isTemporaryCardFailure(error) ||
          !deposits.bankBalanceSnapshots.length
        )
          throw error;
        if (!(await hasValidSession(page)))
          throw new TaishinConnectionError(
            "系統忙碌，無法確認登入狀態，請重新驗證。",
          );
        failedItem("credit", "銀行暫時無法提供信用卡資料");
        console.warn("[taishin] card query unavailable; saving deposits only");
        return { ...deposits, creditCardBills: [] };
      }
      setStage("parse_payload");
      if (payloads.hasCreditCard === false) confirmedNoCard();
      const credit = parseTaishinCreditCardData(payloads, now);
      if (
        payloads.hasCreditCard !== false &&
        !cardEvidence(payloads.summary) &&
        !cardEvidence(payloads.overview) &&
        !credit.creditCardBills.length &&
        !credit.bankTransactions.length
      )
        failedItem("credit", "只有空白帳務資料，無法確認是否持卡");
      return {
        bankAccounts: [...deposits.bankAccounts, ...credit.bankAccounts],
        bankBalanceSnapshots: [
          ...deposits.bankBalanceSnapshots,
          ...credit.bankBalanceSnapshots,
        ],
        bankTransactions: [
          ...deposits.bankTransactions,
          ...credit.bankTransactions,
        ],
        creditCardBills: credit.creditCardBills,
      };
    },
    { ...deposits, creditCardBills: [] },
  );
}

async function fetchCreditCardPayloads(
  page: BrowserPage,
  setStage: (stage: TaishinSyncStage) => void,
): Promise<TaishinCreditCardPayloads> {
  try {
    return await fetchCardholderPayloads(page, setStage);
  } catch (error) {
    if (!(error instanceof TaishinNoCreditCardError)) throw error;
    return { hasCreditCard: false, summary: undefined, bills: [] };
  }
}

async function fetchCardholderPayloads(
  page: BrowserPage,
  setStage: (stage: TaishinSyncStage) => void,
) {
  let summary: unknown = { value: {}, error: null };
  let overview: unknown;
  let realtime: unknown;
  let incomplete: string | undefined;
  const readOverview = () =>
    postJson(page, OVERVIEW_PATH, {}, OPTIONAL_API_TIMEOUT_MS);
  const bills: unknown[] = [];
  try {
    let months: ReturnType<typeof recentMonths> = [];
    let fetchBill:
      | ((month: ReturnType<typeof recentMonths>[number]) => Promise<unknown>)
      | undefined;
    try {
      setStage("fetch_summary");
      summary = await postJson(page, SUMMARY_PATH, {}, OPTIONAL_API_TIMEOUT_MS);
      const billingContext = taishinBillingContext(summary);
      months = recentMonths(BANK_SYNC_MONTHS, billingContext.anchor);
      fetchBill = ({ year, month }) =>
        postJson(
          page,
          BILL_PATH,
          {
            org: billingContext.org,
            byear: String(year),
            bmonth: String(month).padStart(2, "0"),
            cardHolderFlagSelected: "1",
            cardNo: "",
          },
          BILL_API_TIMEOUT_MS,
        );
      setStage("fetch_current_bill");
      const currentBill = await fetchBill(months[0]!);
      if (hasBillPayload(currentBill)) bills.push(currentBill);
      overview = await readOverview().catch((error) => {
        if (
          error instanceof TaishinNoCreditCardError ||
          error instanceof TaishinVerificationRequiredError
        )
          throw error;
        incomplete = "本期繳款查詢失敗";
        console.warn(
          `[taishin] current payment overview skipped: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return undefined;
      });
    } catch (error) {
      if (error instanceof TaishinNoCreditCardError) throw error;
      if (error instanceof TaishinVerificationRequiredError) throw error;
      if (!(error instanceof TaishinConnectionError)) throw error;
      // The overview is independent of the bill period. A failed bill query never proves absence.
      incomplete = "帳單查詢失敗";
      try {
        overview = await readOverview();
      } catch (probeError) {
        if (
          !(probeError instanceof TaishinConnectionError) ||
          probeError instanceof TaishinVerificationRequiredError
        )
          throw probeError;
      }
      console.warn(`[taishin] optional bill sync skipped: ${error.message}`);
    }
    // The official page initializes summary/current bill before opening these
    // details. Mandatory transaction queries stay outside optional bill fallback.
    setStage("fetch_realtime");
    realtime = await fetchRealtimeTransactions(page);
    setStage("fetch_unbilled");
    const unbilled = await postJson(
      page,
      UNBILLED_PATH,
      "",
      REQUIRED_API_TIMEOUT_MS,
    );
    if (bills.length > 0 && fetchBill) {
      setStage("fetch_historical_bills");
      for (const month of months.slice(1)) {
        try {
          const bill = await fetchBill(month);
          if (hasBillPayload(bill)) bills.push(bill);
        } catch (error) {
          if (
            error instanceof TaishinNoCreditCardError ||
            error instanceof TaishinVerificationRequiredError
          )
            throw error;
          if (!(error instanceof TaishinConnectionError)) throw error;
          failedItem("credit", "歷史帳單查詢失敗");
        }
      }
    }
    if (incomplete) failedItem("credit", incomplete);
    return { summary, overview, bills, realtime, unbilled };
  } catch (error) {
    if (
      error instanceof TaishinNoCreditCardError &&
      (bills.length ||
        cardEvidence(summary) ||
        cardEvidence(overview) ||
        cardEvidence(realtime))
    ) {
      throw new TaishinConnectionError("台新持卡狀態與帳務資料不一致。");
    }
    throw error;
  }
}

function isTemporaryCardFailure(error: unknown) {
  return (
    error instanceof TaishinTransientConnectionError ||
    (error instanceof TaishinConnectionError &&
      /系統忙碌|無法取得資料/.test(error.message) &&
      !/登入|驗證|授權|認證|session/i.test(error.message))
  );
}

async function fetchRealtimeTransactions(page: BrowserPage) {
  for (let attempt = 1; attempt <= REALTIME_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await postJson(page, REALTIME_PATH, "", REQUIRED_API_TIMEOUT_MS);
    } catch (error) {
      if (!isTemporaryCardFailure(error)) throw error;
      if (attempt < REALTIME_RETRY_ATTEMPTS) {
        console.warn(
          `[taishin] realtime retry ${attempt}/${REALTIME_RETRY_ATTEMPTS}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 250));
      } else {
        throw error;
      }
    }
  }
  throw new TaishinConnectionError("台新即時消費重試耗盡。");
}

function hasBillPayload(payload: unknown) {
  if (!isRecord(payload) || !isRecord(payload.value)) return false;
  return (
    typeof payload.value.showAccoutnYM === "string" &&
    payload.value.showAccoutnYM.trim().length > 0
  );
}

async function hasValidSession(
  page: BrowserPage,
  diagnostic?: SessionCheckDiagnostic,
) {
  try {
    const payload = await postJson(
      page,
      SESSION_CHECK_PATH,
      {},
      REQUIRED_API_TIMEOUT_MS,
      diagnostic,
    );
    const expired = isRecord(payload) && payload.RESULT === "EXPIRED";
    const hasSessionId =
      isRecord(payload) &&
      typeof payload.DBSESSIONID === "string" &&
      payload.DBSESSIONID.length > 0;
    if (diagnostic) {
      const result = isRecord(payload) ? payload.RESULT : undefined;
      Object.assign(diagnostic, {
        expired,
        hasSessionId,
        result: safeLoginCode(result),
      });
    }
    return !expired && hasSessionId;
  } catch {
    if (diagnostic) diagnostic.checkFailed = true;
    return false;
  }
}

async function postJson(
  page: BrowserPage,
  path: string,
  body?: JsonRecord | string,
  timeoutMs = REQUIRED_API_TIMEOUT_MS,
  diagnostic?: SessionCheckDiagnostic,
) {
  const response = await page.evaluate(
    async (input: {
      path: string;
      body?: JsonRecord | string;
      timeoutMs: number;
    }) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
      try {
        const response = await fetch(input.path, {
          method: "POST",
          headers: {
            Accept: "application/json, text/plain, */*",
            "Content-Type":
              typeof input.body === "string"
                ? "application/x-www-form-urlencoded"
                : "application/json",
          },
          body:
            typeof input.body === "string"
              ? input.body
              : input.body
                ? JSON.stringify(input.body)
                : undefined,
          credentials: "same-origin",
          signal: controller.signal,
        });
        return {
          ok: response.ok,
          status: response.status,
          contentType: response.headers.get("content-type") ?? "",
          text: await response.text(),
          timedOut: false,
          errorName: "",
          errorMessage: "",
        };
      } catch (error) {
        const errorName = error instanceof Error ? error.name : "UnknownError";
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          status: 0,
          contentType: "",
          text: "",
          timedOut: controller.signal.aborted || errorName === "AbortError",
          errorName,
          errorMessage,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
    { path, body, timeoutMs },
  );
  const endpoint = taishinEndpointLabel(path);
  if (diagnostic) {
    Object.assign(diagnostic, {
      httpStatus: response.status,
      isJson: response.contentType.includes("application/json"),
      timedOut: response.timedOut === true,
    });
  }
  if (response.timedOut) {
    throw new TaishinTransientConnectionError(
      `台新銀行 API ${endpoint} 請求逾時。`,
    );
  }
  if (response.status === 0) {
    const detail = browserFetchErrorDetail(
      response.errorName,
      response.errorMessage,
    );
    throw new TaishinTransientConnectionError(
      `台新銀行 API ${endpoint} 網路請求失敗${detail ? `（${detail}）` : ""}。`,
    );
  }
  if (!response.ok) {
    const ErrorClass =
      response.status >= 500
        ? TaishinTransientConnectionError
        : TaishinConnectionError;
    throw new ErrorClass(
      `台新銀行 API ${endpoint} 回應 HTTP ${response.status}。`,
    );
  }
  if (!response.contentType.includes("application/json")) {
    if (/登入|login/i.test(response.text)) {
      throw new TaishinVerificationRequiredError(
        "台新銀行 session 已失效，需要重新登入。",
      );
    }
    throw new TaishinConnectionError("台新銀行 API 回應不是 JSON。");
  }
  try {
    const payload = JSON.parse(response.text) as unknown;
    if (
      isRecord(payload) &&
      (payload.RESULT === "EXPIRED" || payload.RESULT === "RESUME")
    )
      throw new TaishinVerificationRequiredError(
        "台新銀行 session 已失效，需要重新登入。",
      );
    if (diagnostic) {
      diagnostic.validJson = true;
      diagnostic.hasApiError = isRecord(payload) && Boolean(payload.error);
    }
    if (isRecord(payload) && Boolean(payload.error)) {
      const detail = summarizeApiError(payload.error);
      if (/請重新登入|登入逾時|session.*(?:失效|expired)/i.test(detail))
        throw new TaishinVerificationRequiredError(
          "台新銀行 session 已失效，需要重新登入。",
        );
      if (isDepositNoPermission(path, detail))
        throw new TaishinDepositNoPermissionError();
      if (
        [REALTIME_PATH, UNBILLED_PATH].includes(path) &&
        isTaishinNoConsumption(payload.error)
      ) {
        return path === REALTIME_PATH
          ? { error: null, value: { fmtRealTxListMap: [] } }
          : { error: null, value: { unpostedTx: {} } };
      }
      if (explicitNoCard(path, payload.error))
        throw new TaishinNoCreditCardError();
      throw new TaishinConnectionError(
        `台新銀行 API ${endpoint} 回傳錯誤${detail ? `：${detail}` : ""}。`,
      );
    }
    if (
      isRecord(payload) &&
      typeof payload.RESULT === "string" &&
      payload.RESULT !== "NORMAL" &&
      payload.ERRORMSG
    ) {
      const detail = summarizeApiError(payload.ERRORMSG);
      if (/請重新登入|登入逾時/.test(detail))
        throw new TaishinVerificationRequiredError(
          "台新銀行 session 已失效，需要重新登入。",
        );
      if (isDepositNoPermission(path, detail))
        throw new TaishinDepositNoPermissionError();
      if (explicitNoCard(path, payload.ERRORMSG))
        throw new TaishinNoCreditCardError();
      throw new TaishinConnectionError(
        `台新銀行 API ${endpoint} 回傳錯誤${detail ? `：${detail}` : ""}。`,
      );
    }
    return payload;
  } catch (error) {
    if (error instanceof TaishinNoCreditCardError) throw error;
    if (error instanceof TaishinDepositNoPermissionError) throw error;
    if (error instanceof TaishinVerificationRequiredError) throw error;
    if (error instanceof TaishinConnectionError) throw error;
    if (diagnostic) diagnostic.validJson = false;
    throw new TaishinConnectionError("台新銀行 API 回應格式無效。");
  }
}

function isDepositNoPermission(path: string, detail: string) {
  return (
    DEPOSIT_NO_PERMISSION_PATHS.includes(path) && detail.startsWith("(EBF0015)")
  );
}

// Sync errors redact 24+ character tokens, which would hide names such as
// getRB08000100QueryRealtimeBalance. Show the program id and a short action
// instead, e.g. "rb0800 QueryRealtimeBalance".
function taishinEndpointLabel(path: string) {
  const [program = "", action = path] = path.split("/").slice(-2);
  return `${program} ${action.replace(/^getRB\d{8}/, "")}`.trim();
}

function browserFetchErrorDetail(name: string, message: string) {
  const safeName = sanitizeBrowserErrorPart(name, 40);
  const safeMessage = sanitizeBrowserErrorPart(message, 160);
  return [safeName, safeMessage].filter(Boolean).join(": ");
}

function sanitizeBrowserErrorPart(value: string, maxLength: number) {
  return value
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

async function openLoginAndFill(
  page: Page,
  config: TaishinConfig,
  reportStage?: ReportBrowserLoginStage,
) {
  reportStage?.("navigate");
  await page.goto(RWD_URL, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
  reportStage?.("form");
  let frame = await findLoginFrame(page);
  if (await isLoggedIn(frame)) return frame;

  const fillLoginForm = (target: BrowserPage) =>
    target.evaluate(
      (values: {
        userId: string;
        account: string;
        password: string;
        identityType: "national" | "foreign" | "china";
      }) => {
        const inputs = Array.from(
          document.querySelectorAll<HTMLInputElement>("input"),
        );
        const renderedInputs = inputs.filter((input) => {
          const rect = input.getBoundingClientRect();
          return (
            !input.disabled &&
            input.type !== "hidden" &&
            rect.width > 0 &&
            rect.height > 0
          );
        });
        const candidateInputs =
          renderedInputs.length >= 4
            ? renderedInputs
            : inputs.filter(
                (input) => !input.disabled && input.type !== "hidden",
              );
        const labelText = (input: HTMLInputElement) => {
          const explicit = input.id
            ? document.querySelector<HTMLLabelElement>(
                `label[for="${CSS.escape(input.id)}"]`,
              )?.innerText
            : "";
          const parentText = input.parentElement?.innerText ?? "";
          const localParent = parentText.length <= 20 ? parentText : "";
          return [
            input.id,
            input.name,
            input.placeholder,
            input.getAttribute("aria-label"),
            input.getAttribute("aria-placeholder"),
            explicit,
            input.closest("label")?.innerText,
            localParent,
          ]
            .filter(Boolean)
            .join(" ");
        };
        const mark = (input: HTMLInputElement | undefined, field: string) => {
          if (!input) return "";
          input.dataset.taishinField = field;
          return `input[data-taishin-field="${field}"]`;
        };
        const setValue = (
          input: HTMLInputElement | undefined,
          value: string,
        ) => {
          if (!input || !value) return;
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value",
          )?.set;
          setter?.call(input, value);
          if (input.value !== value) input.value = value;
          input.dispatchEvent(
            new InputEvent("input", {
              bubbles: true,
              composed: true,
              data: value,
              inputType: "insertText",
            }),
          );
          input.dispatchEvent(new Event("change", { bubbles: true }));
        };
        const find = (pattern: RegExp) =>
          candidateInputs.find((input) => pattern.test(labelText(input)));
        const password =
          find(/使用者密碼|password|passwd/i) ??
          candidateInputs.find((input) => input.type === "password");
        const captcha =
          find(/驗證碼|captcha|validate|check.?code/i) ??
          candidateInputs.find(
            (input) =>
              input !== password &&
              input.maxLength >= 4 &&
              input.maxLength <= 8 &&
              (input.inputMode === "numeric" || input.pattern.includes("\\d")),
          ) ??
          candidateInputs.at(-1);
        const identityInputs = candidateInputs.filter(
          (input) =>
            input !== password &&
            input !== captcha &&
            ["", "text", "tel"].includes(input.type),
        );
        const matchedUserId = find(/身分證|統一編號|cust(?:omer)?id/i);
        const userId =
          matchedUserId &&
          matchedUserId !== password &&
          matchedUserId !== captcha
            ? matchedUserId
            : identityInputs[0];
        const matchedAccount = find(
          /使用者代(?:號|碼)|登入代(?:號|碼)|user(?:id|code)/i,
        );
        const account =
          matchedAccount &&
          matchedAccount !== userId &&
          matchedAccount !== password &&
          matchedAccount !== captcha
            ? matchedAccount
            : identityInputs.find((input) => input !== userId);
        setValue(userId, values.userId);
        setValue(account, values.account);
        setValue(password, values.password);
        // The official form decides from the first two characters (letter + 1/2
        // is a national ID). Other IDs must pick 外國身分 or 大陸身分: its
        // CustIdCheck otherwise pops 「請點選身分。」 and never submits.
        let identity: "not_required" | "selected" | "missing" | "unavailable" =
          "not_required";
        if (!/^[A-Za-z][12]/.test(values.userId.trim())) {
          if (
            values.identityType !== "foreign" &&
            values.identityType !== "china"
          ) {
            identity = "missing";
          } else {
            // switchID (bound to keyup/blur) sets foreignBlk, which the
            // submit check requires besides the radio's v-model value.
            userId?.dispatchEvent(new Event("blur"));
            const radio = document.querySelector<HTMLInputElement>(
              values.identityType === "foreign" ? "#foreigner" : "#chinese",
            );
            if (radio?.type === "radio") {
              const label = document.querySelector<HTMLLabelElement>(
                `label[for="${CSS.escape(radio.id)}"]`,
              );
              (label ?? radio).click();
            }
            identity = radio?.checked ? "selected" : "unavailable";
          }
        }
        return {
          userId: mark(userId, "user-id"),
          account: mark(account, "account"),
          password: mark(password, "password"),
          captcha: mark(captcha, "captcha"),
          identity,
        };
      },
      {
        userId: config.userId ?? "",
        account: config.account ?? "",
        password: config.password ?? "",
        identityType: config.identityType ?? "national",
      },
    );
  let selectors: Awaited<ReturnType<typeof fillLoginForm>>;
  for (let attempt = 1; ; attempt += 1) {
    try {
      selectors = await fillLoginForm(frame);
      break;
    } catch (error) {
      if (!isFrameDetached(frame)) throw error;
      if (attempt >= LOGIN_FRAME_ATTEMPTS)
        throw new TaishinLoginFrameDetachedError(error);
      frame = await findLoginFrame(page);
      if (await isLoggedIn(frame)) return frame;
    }
  }
  if (
    !selectors.userId ||
    !selectors.account ||
    !selectors.password ||
    !selectors.captcha
  ) {
    throw new TaishinConnectionError("台新登入頁欄位結構已變更。");
  }
  if (selectors.identity === "missing") {
    throw new TaishinIdentityTypeRequiredError();
  }
  if (selectors.identity === "unavailable") {
    // Nothing was submitted; the form without the radio would not submit.
    throw new TaishinConnectionError("台新登入頁身分別欄位結構已變更。");
  }
  return frame;
}

async function openLoginAndCaptureCaptcha(page: Page, config: TaishinConfig) {
  const frame = await openLoginAndFill(page, config);
  try {
    return { frame, captcha: await captureCaptcha(frame) };
  } catch (error) {
    if (
      !(error instanceof TaishinCaptchaUnavailableError) ||
      error instanceof TaishinLoginFrameDetachedError
    )
      throw error;
    return { frame, captcha: await refreshCaptcha(page, frame) };
  }
}

async function refreshCaptcha(networkPage: Page, frame: BrowserPage) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const waits: Promise<unknown>[] = [];
  let tokenHttpStatus: number | undefined;
  let tokenResult: string | undefined;
  let imageHttpStatus: number | undefined;
  let sourceChanged = false;
  let outcome = "request_unavailable";
  try {
    const previousSource = await frame.evaluate((selector) => {
      const image = document.querySelector<HTMLImageElement>(selector);
      return image?.currentSrc || image?.src;
    }, CAPTCHA_IMAGE_SELECTOR);
    const requestFrame =
      frame === networkPage ? networkPage.mainFrame() : frame;
    const waitOptions = {
      timeout: CAPTCHA_IMAGE_TIMEOUT_MS,
      signal: controller.signal,
    };
    // Register before clicking. A response from an earlier, still pending
    // genAuth() must not satisfy this refresh's token wait.
    const tokenRequest = networkPage.waitForRequest(
      (request) =>
        request.url().split("?")[0] === `${BANK_ORIGIN}${CAPTCHA_TOKEN_PATH}` &&
        request.method() === "POST" &&
        request.frame() === requestFrame,
      waitOptions,
    );
    waits.push(tokenRequest);
    const token = networkPage
      .waitForResponse(
        async (response) =>
          response.url().split("?")[0] ===
            `${BANK_ORIGIN}${CAPTCHA_TOKEN_PATH}` &&
          response.request() === (await tokenRequest),
        waitOptions,
      )
      .then(async (response) => {
        tokenHttpStatus = response.status();
        outcome = "token_invalid";
        const payload: unknown = await response.json();
        const result = isRecord(payload) ? payload.RESULT : undefined;
        tokenResult = ["NORMAL", "ERROR", "EXPIRED", "RESUME"].includes(
          typeof result === "string" ? result : "",
        )
          ? String(result)
          : "unrecognized";
        if (
          !response.ok() ||
          !isRecord(payload) ||
          payload.RESULT !== "NORMAL" ||
          typeof payload.ECTOKEN !== "string" ||
          !payload.ECTOKEN
        ) {
          throw new TaishinCaptchaUnavailableError(
            "台新驗證碼換圖未能取得有效 Token，請稍後再試。",
          );
        }
        outcome = "image_unavailable";
        return payload.ECTOKEN;
      });
    waits.push(token);
    const imageResponse = networkPage.waitForResponse(async (response) => {
      const url = new URL(response.url());
      return (
        url.origin === BANK_ORIGIN &&
        url.pathname === CAPTCHA_IMAGE_PATH &&
        response.request().frame() === requestFrame &&
        url.searchParams.get("TOKEN") === (await token)
      );
    }, waitOptions);
    waits.push(imageResponse);
    const [, , , response] = await Promise.all([
      frame.evaluate(
        ({ selector, origin, path }) => {
          const image = document.querySelector<HTMLImageElement>(selector);
          if (!image) throw new Error("CAPTCHA refresh control unavailable");
          const url = new URL(image.src, document.baseURI);
          if (url.origin !== origin || url.pathname !== path)
            throw new Error("CAPTCHA refresh target changed");
          // Use the bank's genAuth click handler, including while a CAPTCHA
          // rejection dialog is visible. The next login clears that dialog.
          image.click();
        },
        {
          selector: CAPTCHA_IMAGE_SELECTOR,
          origin: BANK_ORIGIN,
          path: CAPTCHA_IMAGE_PATH,
        },
      ),
      tokenRequest,
      token,
      imageResponse,
    ]);
    imageHttpStatus = response.status();
    sourceChanged = response.url() !== previousSource;
    if (!response.ok() || !sourceChanged) {
      throw new TaishinCaptchaUnavailableError(
        "台新驗證碼換圖沒有載入新圖片，請稍後再試。",
      );
    }
    outcome = "capture_failed";
    const captcha = await captureCaptcha(frame, response.url());
    outcome = "ready";
    return captcha;
  } catch (error) {
    if (error instanceof TaishinCaptchaUnavailableError) throw error;
    if (isFrameDetached(frame)) throw new TaishinLoginFrameDetachedError(error);
    throw new TaishinCaptchaUnavailableError(
      "台新驗證碼換圖未完成或圖片尚未就緒，請稍後再試。",
      error,
    );
  } finally {
    controller.abort();
    await Promise.allSettled(waits);
    console.log(
      JSON.stringify({
        event: "taishin_captcha_refresh",
        connectorId: "taishin",
        outcome,
        tokenHttpStatus,
        tokenResult,
        imageHttpStatus,
        sourceChanged,
        elapsedMs: Date.now() - startedAt,
      }),
    );
  }
}

async function typeInput(page: BrowserPage, selector: string, value: string) {
  await page.type(selector, value, { delay: 20 });
}

async function captureCaptcha(page: BrowserPage, expectedSource?: string) {
  try {
    return await captureCaptchaImage(page, expectedSource);
  } catch (error) {
    if (
      isFrameDetached(page) &&
      !(error instanceof TaishinLoginFrameDetachedError)
    )
      throw new TaishinLoginFrameDetachedError(error);
    throw error;
  }
}

async function captureCaptchaImage(page: BrowserPage, expectedSource?: string) {
  const imageTarget = {
    selector: CAPTCHA_IMAGE_SELECTOR,
    origin: BANK_ORIGIN,
    path: CAPTCHA_IMAGE_PATH,
    expectedSource,
  };
  try {
    const ready = await page.waitForFunction(
      ({ selector, origin, path, expectedSource }: typeof imageTarget) => {
        const captchaInput = document.querySelector<HTMLInputElement>(
          'input[data-taishin-field="captcha"]',
        );
        if (!captchaInput) return false;
        const image = document.querySelector<HTMLImageElement>(selector);
        if (!image?.complete || image.naturalWidth <= 0) return false;
        const source = image.currentSrc || image.src;
        const url = new URL(source, document.baseURI);
        if (
          url.origin !== origin ||
          url.pathname !== path ||
          (expectedSource && source !== expectedSource)
        )
          return false;
        const rect = image.getBoundingClientRect();
        return rect.width >= 50 && rect.height >= 20;
      },
      { timeout: CAPTCHA_IMAGE_TIMEOUT_MS },
      imageTarget,
    );
    await ready.dispose();
  } catch (error) {
    throw new TaishinCaptchaUnavailableError(
      "台新登入頁沒有在期限內取得圖形驗證碼。",
      error,
    );
  }
  const target = await page
    .evaluate(
      async ({
        selector,
        origin,
        path,
        expectedSource,
      }: typeof imageTarget) => {
        const captchaInput = document.querySelector<HTMLInputElement>(
          'input[data-taishin-field="captcha"]',
        );
        const image = document.querySelector<HTMLImageElement>(selector);
        if (!captchaInput || !image?.complete || image.naturalWidth <= 0)
          return undefined;
        const source = image.currentSrc || image.src;
        const url = new URL(source, document.baseURI);
        if (
          url.origin !== origin ||
          url.pathname !== path ||
          (expectedSource && source !== expectedSource)
        )
          return undefined;
        await image.decode();
        const rect = image.getBoundingClientRect();
        if (rect.width < 50 || rect.height < 20) return undefined;
        const declaredLength = captchaInput.maxLength;
        return {
          selector,
          source,
          digitCount:
            declaredLength >= 4 && declaredLength <= 8 ? declaredLength : 6,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      },
      imageTarget,
    )
    .catch((error: unknown) => {
      throw new TaishinCaptchaUnavailableError(
        "台新圖形驗證碼尚未解碼或已更新，請稍後再試。",
        error,
      );
    });
  if (!target) {
    throw new TaishinCaptchaUnavailableError(
      "台新登入頁沒有在期限內取得圖形驗證碼。",
    );
  }
  const image = await page.$(target.selector);
  if (!image)
    throw new TaishinCaptchaUnavailableError("台新圖形驗證碼已失效。");
  try {
    const bytes = await image.screenshot({ type: "jpeg" });
    const current = await image.evaluate((element, source) => {
      const image = element as HTMLImageElement;
      return (
        image.isConnected &&
        image.complete &&
        image.naturalWidth > 0 &&
        (image.currentSrc || image.src) === source
      );
    }, target.source);
    if (!current)
      throw new TaishinCaptchaUnavailableError(
        "台新圖形驗證碼在擷取時已更新，請稍後再試。",
      );
    console.log(
      JSON.stringify({
        event: "taishin_captcha_captured",
        connectorId: "taishin",
        mode: expectedSource ? "refresh" : "initial",
        imageWidth: target.width,
        imageHeight: target.height,
        imageByteLength:
          typeof bytes === "string"
            ? toArrayBuffer(bytes).byteLength
            : bytes.byteLength,
      }),
    );
    return {
      bytes,
      digitCount: target.digitCount,
      width: target.width,
      height: target.height,
    };
  } catch (error) {
    // The image can disappear between readiness checks and the screenshot.
    // No login has been submitted, so use the existing preparation retry.
    if (
      error instanceof Error &&
      /^(?:Node is either not visible or not an HTMLElement|Node is detached from document|Node has 0 (?:width|height)\.)$/.test(
        error.message,
      )
    ) {
      throw new TaishinCaptchaUnavailableError(
        "台新圖形驗證碼尚未顯示或已更新，請稍後再試。",
        error,
      );
    }
    throw error;
  } finally {
    await image.dispose();
  }
}

async function submitLogin(
  page: BrowserPage,
  captcha: string,
  mode: "manual" | "automatic" = "automatic",
  networkPage?: Page,
  onLoginRequest?: () => void,
) {
  const startedAt = Date.now();
  const sessionChecks: SessionCheckDiagnostic[] = [];
  let loginRequestCount = 0;
  let loginResponseCount = 0;
  const pendingResponses: Promise<void>[] = [];
  const isLoginUrl = (url: string) =>
    url.split("?")[0] ===
    "https://my.taishinbank.com.tw/TIBNetBank/svc/web/login/login";
  const onRequest = (request: HTTPRequest) => {
    if (!isLoginUrl(request.url())) return;
    loginRequestCount += 1;
    onLoginRequest?.();
  };
  const onResponse = (response: HTTPResponse) => {
    if (!isLoginUrl(response.url())) return;
    loginResponseCount += 1;
    pendingResponses.push(logLoginResponse(response, mode));
  };
  networkPage?.on("request", onRequest);
  networkPage?.on("response", onResponse);
  try {
    const captchaInput =
      'input[data-taishin-field="captcha"], input[placeholder*="驗證碼"]';
    await typeInput(page, captchaInput, captcha).catch((error: unknown) => {
      // Still before the login click, so no request has been submitted.
      if (isFrameDetached(page))
        throw new TaishinLoginFrameDetachedError(error);
      throw error;
    });
    const loginButton = await page.evaluate(() => {
      const normalize = (value: string | null | undefined) =>
        value?.replace(/\s+/g, "").trim() ?? "";
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>("body *"),
      ).filter((element) => {
        const rect = element.getBoundingClientRect();
        const label =
          element.tagName === "INPUT"
            ? (element as HTMLInputElement).value
            : element.innerText;
        return (
          !element.hidden &&
          !("disabled" in element && Boolean(element.disabled)) &&
          element.getAttribute("aria-disabled") !== "true" &&
          rect.width > 0 &&
          rect.height > 0 &&
          [label, element.getAttribute("aria-label"), element.title].some(
            (value) => normalize(value) === "登入網銀",
          )
        );
      });
      const target =
        candidates.find((element) =>
          element.matches(
            'button, a, input[type="button"], input[type="submit"], [role="button"], [class*="btn"], [class*="button"]',
          ),
        ) ?? candidates.at(-1);
      if (!target) return false;
      target.dataset.taishinLogin = "submit";
      target.click();
      return true;
    });
    if (!loginButton) {
      throw new TaishinConnectionError("台新登入按鈕結構已變更。");
    }

    for (let attempt = 0; attempt < LOGIN_RESULT_ATTEMPTS; attempt += 1) {
      const detail = await readLoginDetail(page);
      if (isMissingLoginField(detail)) {
        await dismissMissingFieldAlert(page);
        throw new TaishinLoginOutcomeUnknownError(
          "台新登入頁沒有帶入身分證字號，請稍後再試。",
        );
      }
      if (isCaptchaRejected(detail)) {
        throw new TaishinCaptchaRejectedError("台新圖形驗證碼錯誤。");
      }
      if (isCredentialRejected(detail)) {
        throw new TaishinCredentialRejectedError(
          "台新登入資料遭銀行拒絕，請確認設定。",
        );
      }
      if (/USER\s*正在線上.*無法登入/i.test(detail)) {
        throw new TaishinVerificationRequiredError(
          "台新網銀已有使用中連線，請先登出後再試。",
        );
      }
      const diagnostic: SessionCheckDiagnostic = {};
      sessionChecks.push(diagnostic);
      if (await hasValidSession(page, diagnostic)) return;
      if (attempt < LOGIN_RESULT_ATTEMPTS - 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, LOGIN_RESULT_POLL_MS),
        );
      }
    }

    console.warn(
      JSON.stringify({
        event: "taishin_login_outcome_unknown",
        mode,
        attempts: sessionChecks.length,
        elapsedMs: Date.now() - startedAt,
        sessionChecks,
        loginRequestCount,
        loginResponseCount,
      }),
    );
    throw new TaishinLoginOutcomeUnknownError(
      mode === "manual"
        ? "台新人工驗證已送出，但尚未確認登入成功，請稍後重新取得驗證碼再試。"
        : loginRequestCount > 0
          ? "台新自動驗證已送出，但尚未確認登入成功。"
          : "台新自動登入請求未送出，請稍後再試。",
    );
  } finally {
    networkPage?.off("request", onRequest);
    networkPage?.off("response", onResponse);
    await Promise.all(pendingResponses);
  }
}

function safeLoginCode(value: unknown) {
  if (typeof value !== "string") return "missing";
  if (!value) return "empty";
  return /^[A-Z][A-Z0-9_]{0,23}$/.test(value) || /^[0-9]{1,3}$/.test(value)
    ? value
    : "unrecognized";
}

async function logLoginResponse(
  response: HTTPResponse,
  mode: "manual" | "automatic",
) {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    // Do not log response bodies or upstream exception messages.
  }
  console.warn(
    JSON.stringify({
      event: "taishin_login_response",
      mode,
      httpStatus: response.status(),
      validJson: payload !== undefined,
      result: safeLoginCode(isRecord(payload) ? payload.RESULT : undefined),
      status: safeLoginCode(isRecord(payload) ? payload.STATUS : undefined),
      hasErrorMessage: isRecord(payload) && Boolean(payload.ERRORMSG),
    }),
  );
}

async function readLoginDetail(page: BrowserPage) {
  return page
    .evaluate(() =>
      (
        document.querySelector<HTMLElement>(".js-popup.active ._popup_text")
          ?.innerText ||
        document.body?.innerText ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1_000),
    )
    .catch(() => "");
}

function isMissingLoginField(detail: string) {
  return /請輸入身分證字號|請輸入.*統一編號/.test(detail);
}

async function dismissMissingFieldAlert(page: BrowserPage) {
  try {
    await page.waitForFunction(
      () => {
        const normalize = (value: string | null | undefined) =>
          value?.replace(/\s+/g, "").trim() ?? "";
        const roots = [
          ...document.querySelectorAll<HTMLElement>(
            "dialog, [role='dialog'], .js-popup.active, .modal, .popup",
          ),
          document.body,
        ];
        for (const root of roots) {
          if (!root || !/請輸入身分證字號/.test(normalize(root.innerText))) {
            continue;
          }
          const confirm = Array.from(
            root.querySelectorAll<HTMLElement>(
              "button, a, [role='button'], input[type='button']",
            ),
          ).find((element) => {
            const label = normalize(
              element.innerText || (element as HTMLInputElement).value,
            );
            return label === "確定";
          });
          if (!confirm) continue;
          confirm.click();
          return true;
        }
        return false;
      },
      { timeout: 1_000 },
    );
  } catch {
    // The validation dialog may already have closed.
  }
}

function isCaptchaRejected(detail: string) {
  return (
    /驗證碼.{0,30}(?:錯誤|有誤|不正確|無效)/.test(detail) ||
    /(?:錯誤|有誤|不正確|無效).{0,30}驗證碼/.test(detail)
  );
}

function isCredentialRejected(detail: string) {
  const field = "(?:密碼|使用者代(?:號|碼)|身分證(?:字號)?|統一編號)";
  const failure = "(?:錯誤|有誤|不正確|無效)";
  return (
    new RegExp(`${field}.{0,30}${failure}`).test(detail) ||
    new RegExp(`${failure}.{0,30}${field}`).test(detail)
  );
}

async function isLoggedIn(page: BrowserPage) {
  return page
    .evaluate(
      () =>
        document.body.innerText.includes("帳戶總覽") &&
        !document.body.innerText.includes("身分證字號"),
    )
    .catch(() => false);
}

async function dismissPasswordReminder(
  page: Page,
  reusedSessionFrame?: BrowserPage,
): Promise<BrowserPage> {
  const deadline = Date.now() + POST_LOGIN_PAGE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // Login can replace the iframe after sessioncheck has already succeeded.
    for (const frame of page.frames()) {
      const state = await frame
        .evaluate((sessionReused) => {
          const popup = document.getElementById("popupLoginChangePwd");
          // Cookie reuse can leave the validated frame on the login view.
          if (!popup && !sessionReused) return "loading";
          if (popup?.classList.contains("active")) return "reminder";
          // The bank schedules showing this mounted popup on the next tick.
          const pendingReminder = document.cookie
            .split(";")
            .some((cookie) => cookie.trim().startsWith("PwdExpired="));
          return pendingReminder ? "pending" : "ready";
        }, frame === reusedSessionFrame)
        .catch(() => "loading" as const);
      if (state === "ready") return frame;
      if (state !== "reminder") continue;

      const dismiss = await frame.$(
        '#popupLoginChangePwd.active button[data-action="hide"]',
      );
      if (!dismiss) {
        throw new TaishinConnectionError("台新密碼提醒的關閉按鈕結構已變更。");
      }
      try {
        await dismiss.evaluate((button) => {
          (button as HTMLButtonElement).click();
        });
        const closed = await frame.waitForFunction(
          () => {
            const popup = document.getElementById("popupLoginChangePwd");
            return (
              popup !== null &&
              !popup.classList.contains("active") &&
              !document.cookie
                .split(";")
                .some((cookie) => cookie.trim().startsWith("PwdExpired="))
            );
          },
          { timeout: 5_000, polling: 100 },
        );
        await closed.dispose();
      } catch (error) {
        throw new TaishinConnectionError(
          "台新登入後的密碼提醒未能關閉，已停止同步。",
          undefined,
          undefined,
          error,
        );
      } finally {
        await dismiss.dispose();
      }
      console.log(
        JSON.stringify({
          event: "taishin_password_reminder_dismissed",
          connectorId: "taishin",
        }),
      );
      return frame;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new TaishinConnectionError(
    "台新登入後頁面或密碼提醒尚未就緒，已停止同步。",
  );
}

function isFrameDetached(page: BrowserPage | undefined) {
  return page !== undefined && "detached" in page && page.detached === true;
}

async function findLoginFrame(page: Page): Promise<BrowserPage> {
  if (!page.frames) return page;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const frames = page.frames();
    for (const frame of frames) {
      const state = await frame
        .evaluate(() => ({
          text: document.body?.innerText ?? "",
          inputCount: document.querySelectorAll("input").length,
        }))
        .catch(() => ({ text: "", inputCount: 0 }));
      if (state.text.includes("帳戶總覽") || state.inputCount >= 4) {
        return frame;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return page.mainFrame();
}

function recentMonths(count: number, anchor = new Date()) {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(
      Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() - index, 1),
    );
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
  });
}

function taishinBillingContext(summary: unknown) {
  const value =
    isRecord(summary) && isRecord(summary.value) ? summary.value : undefined;
  const knownOrganizations = ["001", "055", "100"];
  const org =
    knownOrganizations.find((candidate) => isRecord(value?.[candidate])) ??
    "001";
  const account = isRecord(value?.[org]) ? value[org] : undefined;
  const statementDate =
    typeof account?.["OUT-DTE-LST-STMT"] === "string"
      ? account["OUT-DTE-LST-STMT"]
      : "";
  const match = /^(\d{4})(\d{2})\d{2}$/.exec(statementDate);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  const anchor =
    year >= 2000 && month >= 1 && month <= 12
      ? new Date(Date.UTC(year, month - 1, 1))
      : new Date();
  return { org, anchor };
}

async function importCookies(page: Page, serialized: string) {
  let cookies: unknown;
  try {
    cookies = JSON.parse(serialized);
  } catch {
    throw new TaishinVerificationRequiredError(
      "台新銀行 session 格式無效，需要重新登入。",
    );
  }
  if (!Array.isArray(cookies)) {
    throw new TaishinVerificationRequiredError(
      "台新銀行 session 格式無效，需要重新登入。",
    );
  }
  const safeCookies = cookies.filter(isRecord).filter((cookie) => {
    const domain = String(cookie.domain ?? "")
      .replace(/^\./, "")
      .toLowerCase();
    return (
      !domain ||
      domain === "my.taishinbank.com.tw" ||
      domain.endsWith(".taishinbank.com.tw")
    );
  });
  if (safeCookies.length === 0) return;
  await page.setCookie(
    ...(safeCookies as unknown as Parameters<Page["setCookie"]>),
  );
}

async function acquireBrowser(browser: Fetcher, preferredSessionId?: string) {
  if (preferredSessionId) {
    const sessions = await puppeteer.sessions(browser).catch(() => []);
    const preferred = sessions.find(
      (session) => session.sessionId === preferredSessionId,
    );
    if (preferred?.connectionId) {
      throw new TaishinBrowserCapacityError(
        "台新驗證碼正在使用中，請稍候再試。",
        3,
      );
    }
    if (preferred) {
      try {
        return await connectBrowserWithCancellation(
          browser,
          preferred.sessionId,
        );
      } catch {
        throw new TaishinBrowserCapacityError(
          "前一個台新驗證工作階段尚未釋放，請稍候再試。",
          3,
        );
      }
    }
  }
  const limits = await puppeteer.limits(browser).catch(() => undefined);
  if (limits && limits.allowedBrowserAcquisitions < 1) {
    throw new BrowserRunCapacityError(
      "acquisition_rate_limit",
      Math.max(
        1,
        Math.ceil(limits.timeUntilNextAllowedBrowserAcquisition / 1000),
      ),
    );
  }
  return launchBrowser(browser, { keep_alive: CAPTCHA_KEEP_ALIVE_MS });
}

async function launchBrowser(
  browser: Fetcher,
  options?: { keep_alive?: number },
): Promise<Browser> {
  return launchBrowserWithRetry(browser, options);
}

function normalizeTaishinSyncError(error: unknown, stage: TaishinSyncStage) {
  if (
    error instanceof TaishinConnectionError ||
    error instanceof TaishinVerificationRequiredError ||
    error instanceof TaishinBrowserCapacityError ||
    error instanceof BrowserRunCapacityError
  ) {
    return error;
  }
  return new TaishinSyncStageError(stage, error);
}

async function closeTaishinBrowser(browser: Browser, binding: Fetcher) {
  if (!(await closeBrowserSession(binding, browser))) {
    console.warn(
      JSON.stringify({
        event: "taishin_browser_cleanup_failed",
        connectorId: "taishin",
        stage: "close_browser",
      }),
    );
  }
}

function safeTaishinRuntimeMessage(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : error === null || error === undefined
        ? ""
        : String(error);
  return sanitizeBrowserErrorPart(message, 240)
    .replace(
      /\b(authorization|cookie|password|passwd|token|secret|session(?:cookies?)?)\s*[:=]\s*([^\s,;]+)/gi,
      "$1=[redacted]",
    )
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9+/_=-]{24,}\b/g, "[redacted]");
}

async function configurePage(page: Page) {
  await page.setViewport({ width: 390, height: 844, isMobile: true });
  await page.setUserAgent(USER_AGENT);
}

function requireCredentials(config: TaishinConfig) {
  if (!config.userId || !config.account || !config.password) {
    throw new TaishinVerificationRequiredError(
      "請先儲存台新身分證字號、使用者代號與使用者密碼。",
    );
  }
  // Checked before acquiring a browser: without the identity choice the bank's
  // form never submits, so the attempt would only spend Browser Run time.
  if (
    taishinRequiresIdentityType(config.userId) &&
    config.identityType !== "foreign" &&
    config.identityType !== "china"
  ) {
    throw new TaishinIdentityTypeRequiredError();
  }
}

function assertCaptcha(value: string, digitCount: number) {
  if (!new RegExp(`^\\d{${digitCount}}$`).test(value)) {
    throw new TaishinCaptchaRejectedError(
      `台新驗證碼必須是 ${digitCount} 位數字。`,
    );
  }
}

function bytesToBase64(bytes: Uint8Array | string) {
  if (typeof bytes === "string") return bytes;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toArrayBuffer(bytes: Uint8Array | string) {
  if (typeof bytes !== "string") {
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
  }
  const binary = atob(bytes);
  const decoded = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    decoded[index] = binary.charCodeAt(index);
  return decoded.buffer;
}

async function captchaImageHash(bytes: ArrayBuffer) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeApiError(value: unknown) {
  const message =
    typeof value === "string"
      ? value
      : isRecord(value) && typeof value.message === "string"
        ? value.message
        : "銀行回傳未識別的錯誤";
  return taishinCardText(safeTaishinRuntimeMessage(message))
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。.!！]+$/, "")
    .slice(0, 300);
}
