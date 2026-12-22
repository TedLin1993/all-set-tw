import { queryItem, confirmedNoCard, failedItem } from "../bank-items";
import { loanAccountName } from "../loan-account-name";
import { depositAccountName } from "../deposit-account-name";
import type { SourceSyncError, SourceSyncErrorSource } from "../sync-error";
import type { SyncResult } from "../types";
import {
  connectBrowserWithCancellation,
  prepareBrowserLoginWithRetry,
  closeBrowserSession,
  type ReportBrowserLoginStage,
} from "../browser.js";
import puppeteer, {
  type Browser,
  type CookieParam,
  type HTTPRequest,
  type Page,
  TimeoutError,
} from "@cloudflare/puppeteer";
import type {
  AutopayAccountHint,
  BankAccount,
  BankBalanceSnapshot,
  BankTransaction,
  CreditCardBill,
} from "../financial-types";
import { BANK_SYNC_MONTHS } from "../sync-window";
import { reportSyncProgress } from "../sync-progress";
import { retryPostLoginStep } from "../post-login-retry";
import {
  CaptchaUnreadableError,
  runAutoCaptchaAttempts,
} from "../captcha-retry";
import { isNoCreditCardMessage } from "../credit-card-status";
import {
  type CathaybkConfig,
  type CathayDepositTransaction,
  assertCathayDepositQuery,
  parseCathayCardStatus,
  parseCathayDepositTransactions,
  parseCathayForeignDeposits,
} from "./protocol";
import {
  CATHAY_LOAN_DETAIL_URL,
  extractCathayLoanDetailDom,
  getCathayApiSession,
  parseCathayLoanAutopayAccount,
  queryCathayLoanAutopayApi,
  type CathayApiSessionResult,
  type CathayLoanAutopayApiResult,
} from "./loan-detail";
import {
  extractCathayLoanOverviewDom,
  isCathayLoanOverviewQuerySettled,
  logCathayLoanDomDiagnostics,
  logCathayLoanStage,
  parseCathayLoanOverviewForSync,
  type CathayLoanRecord,
} from "./loan-overview";
import {
  parseCathayLoanOverviewApi,
  queryCathayLoanOverviewApi,
  type CathayLoanOverviewApiParseResult,
  type CathayLoanOverviewApiResponse,
} from "./loan-overview-api";
import { cleanCathayCaptcha } from "./captcha-image";

const LOGIN_URL = "https://www.cathaybk.com.tw/MyBank/";
const DEPOSIT_OVERVIEW_URL =
  "https://www.cathaybk.com.tw/OnlineBanking/AcctInq/B0101_DepInq";
const FOREIGN_DEPOSIT_OVERVIEW_URL =
  "https://www.cathaybk.com.tw/OnlineBanking/FAcctInq/R0101_FDepInq";
const CREDIT_CARD_OVERVIEW_URL =
  "https://www.cathaybk.com.tw/OnlineBanking/CQuery/C0101_BillOverview";
const CREDIT_CARD_BILL_URL =
  "https://www.cathaybk.com.tw/OnlineBanking/CQuery/C0102_BillInq";
const LOAN_OVERVIEW_URL =
  "https://www.cathaybk.com.tw/OnlineBanking/LoanInq/L0101_LoanInq";

const API_DEPOSIT_TX = "B_ACCT_Q_TransferDetail";
const API_FOREIGN_DEPOSIT_OVERVIEW = "R_ACCT_Q_OverView";
const API_CARD_STATUS = "C_COM_Q_CardStatus";
const API_CARD_LATEST_BILL = "C_CardInfo_Q_LatestBill";
const OTP_SESSION_TTL_MS = 2 * 60 * 1000;
const CAPTCHA_SESSION_TTL_MS = 2 * 60 * 1000;
const TRUSTED_DEVICE_NAME = "ALL SET 同步";
const OTP_SUBMIT_LABEL_PATTERN = /驗證|確認|確定|送出|登入/;
const TRUST_DEVICE_CONTEXT_PATTERN =
  /登入安全再升級|立即啟用|信任裝置|設定裝置名稱|裝置名稱|裝置暱稱|確定加入/;
const TRUST_DEVICE_CONFIRM_PATTERN =
  /確定加入|確認加入|完成設定|^確定$|^確認$|^完成$/;
const CAPTCHA_DIGIT_COUNT = 5;

/** 回傳辨識出的驗證碼；結果不符格式時拋出 CaptchaUnreadableError。 */
export type RecognizeCathayCaptcha = (
  imageBytes: ArrayBuffer,
  contentType: string,
  digitCount: number,
) => Promise<string>;

class CathayCaptchaRejectedError extends Error {
  constructor() {
    super("國泰世華圖形驗證碼錯誤。");
    this.name = "CathayCaptchaRejectedError";
  }
}

/** 自動辨識驗證碼失敗；sync.ts 轉為 ManualCaptchaRequiredError 改走人工驗證。 */
export class CathayAutoCaptchaFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CathayAutoCaptchaFailedError";
  }
}

/** 人工輸入的圖形驗證碼遭銀行拒絕、格式不符或遇到登出提示；不清除信任裝置 cookie。 */
export class CathayManualCaptchaRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CathayManualCaptchaRejectedError";
  }
}

/** 人工輸入圖形驗證碼的 Browser session 已逾時或不存在；不清除信任裝置 cookie。 */
export class CathayCaptchaSessionExpiredError extends Error {
  constructor() {
    super("國泰世華圖形驗證碼已逾時，請重新取得驗證碼。");
    this.name = "CathayCaptchaSessionExpiredError";
  }
}

/** 準備人工驗證碼時登入頁未出現驗證碼欄位。 */
export class CathayNoCaptchaRequiredError
  extends Error
  implements SourceSyncErrorSource
{
  constructor() {
    super("國泰世華登入頁目前未要求圖形驗證碼，請直接點「同步」。");
    this.name = "CathayNoCaptchaRequiredError";
  }

  toSyncError(): SourceSyncError {
    return {
      status: 400,
      code: "USER_ACTION_REQUIRED",
      needsUserAction: false,
    };
  }
}

export type PreparedCathayCaptcha = {
  browserSessionId: string;
  browserSessionExpiresAt: string;
  captchaDigitCount: number;
  captchaImage: string;
};

export class CathayVerificationRequiredError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string) {
    super(message);
    this.name = "CathayVerificationRequiredError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "USER_ACTION_REQUIRED", needsUserAction: true };
  }
}

export class CathayOtpChannelRequiredError extends CathayVerificationRequiredError {
  constructor(
    message: string,
    readonly browserSessionId: string,
    readonly browserSessionExpiresAt: string,
  ) {
    super(message);
    this.name = "CathayOtpChannelRequiredError";
  }

  toSyncError(): SourceSyncError {
    return {
      status: 400,
      code: "CATHAY_OTP_CHANNEL_REQUIRED",
      needsUserAction: true,
    };
  }
}

export class CathayOtpRequiredError extends CathayVerificationRequiredError {
  constructor(
    message: string,
    readonly channel: "email" | "sms",
  ) {
    super(message);
    this.name = "CathayOtpRequiredError";
  }

  toSyncError(): SourceSyncError {
    return {
      status: 400,
      code:
        this.channel === "sms"
          ? "CATHAY_SMS_OTP_REQUIRED"
          : "CATHAY_EMAIL_OTP_REQUIRED",
      needsUserAction: true,
    };
  }
}

export class CathayOtpInvalidError extends CathayVerificationRequiredError {
  constructor(
    message = "國泰世華驗證碼錯誤或已逾時，請重新輸入或取得驗證碼。",
  ) {
    super(message);
    this.name = "CathayOtpInvalidError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "CATHAY_OTP_INVALID", needsUserAction: true };
  }
}

export class CathayOtpSessionExpiredError extends CathayVerificationRequiredError {
  constructor() {
    super("國泰世華驗證工作階段已逾時，請重新同步後再取得驗證碼。");
    this.name = "CathayOtpSessionExpiredError";
  }

  toSyncError(): SourceSyncError {
    return {
      status: 400,
      code: "CATHAY_OTP_SESSION_EXPIRED",
      needsUserAction: true,
    };
  }
}

function maskAccountNumber(value: string) {
  const suffix = value.slice(-4);
  return suffix ? `***${suffix}` : "***";
}

type Scraped = {
  bankAccounts: Array<Omit<BankAccount, "id" | "connectorId">>;
  bankBalanceSnapshots: Array<Omit<BankBalanceSnapshot, "id" | "connectorId">>;
  bankTransactions: Array<Omit<BankTransaction, "id" | "connectorId">>;
  creditCardBills: Array<Omit<CreditCardBill, "id" | "connectorId">>;
  loanOverviewComplete?: boolean;
};

type LoanScraped = Scraped & { loanOverviewComplete: boolean };

export function createCathaybkConnector(
  browser?: Fetcher,
  recognizeCaptcha?: RecognizeCathayCaptcha,
) {
  return {
    id: "cathaybk" as const,
    name: "國泰世華銀行 Cathay United Bank",

    async sync(
      config: CathaybkConfig,
      _cursor?: string,
    ): Promise<SyncResult<never> & { loanOverviewComplete: boolean }> {
      if (!config.userId || !config.account || !config.password) {
        throw new Error(
          "Cathay United Bank requires userId (身分證字號), account (用戶代號), and password.",
        );
      }

      if (!browser) {
        throw new Error("Cathay United Bank requires the BROWSER binding.");
      }

      const {
        bankAccounts,
        bankBalanceSnapshots,
        bankTransactions,
        creditCardBills,
        loanOverviewComplete,
        freshCookies,
        sessionExpiresAt,
      } = await scrapeWithBrowser(browser, config, recognizeCaptcha);

      return {
        records: [],
        bankAccounts,
        bankBalanceSnapshots,
        bankTransactions,
        creditCardBills,
        loanOverviewComplete,
        cursor: JSON.stringify({
          sessionCookies: freshCookies,
          sessionExpiresAt,
          syncedAt: new Date().toISOString(),
        }),
      };
    },
  };
}

async function scrapeWithBrowser(
  browserBinding: Fetcher,
  config: CathaybkConfig,
  recognizeCaptcha: RecognizeCathayCaptcha | undefined,
) {
  const reconnectingOtp = Boolean(config.browserSessionId);
  const reconnectingCaptcha =
    !reconnectingOtp &&
    Boolean(config.captchaBrowserSessionId && config.captcha);
  if (
    reconnectingOtp &&
    (!config.browserSessionExpiresAt ||
      new Date(config.browserSessionExpiresAt) <= new Date())
  ) {
    throw new CathayOtpSessionExpiredError();
  }
  if (
    reconnectingCaptcha &&
    (!config.captchaBrowserSessionExpiresAt ||
      new Date(config.captchaBrowserSessionExpiresAt) <= new Date())
  ) {
    throw new CathayCaptchaSessionExpiredError();
  }

  const syncWindowDays = BANK_SYNC_MONTHS * 30;
  let b: Browser | undefined;
  let page: Page | undefined;
  let preserveSession = false;
  let loggedOut = false;
  let phase = "browser";

  try {
    console.log(
      reconnectingOtp
        ? "[cathaybk] reconnecting to verification session"
        : reconnectingCaptcha
          ? "[cathaybk] reconnecting to manual captcha session"
          : "[cathaybk] launching browser",
    );
    if (reconnectingOtp) {
      b = await connectCathayBrowser(browserBinding, config.browserSessionId!);
      const pages = await b.pages();
      page = pages[0] ?? (await b.newPage());
      await page.setViewport({ width: 1280, height: 800 });
    } else if (reconnectingCaptcha) {
      b = await connectCathayBrowser(
        browserBinding,
        config.captchaBrowserSessionId!,
        () => new CathayCaptchaSessionExpiredError(),
      );
      const pages = await b.pages();
      page = pages[0] ?? (await b.newPage());
      await page.setViewport({ width: 1280, height: 800 });
    } else {
      const prepared = await prepareBrowserLoginWithRetry({
        binding: browserBinding,
        connectorId: "cathaybk",
        launchOptions: { keep_alive: OTP_SESSION_TTL_MS },
        prepare: async (
          browser,
          observePage,
          _signal,
          _attempt,
          reportStage,
        ) => {
          const pages = await browser.pages();
          const page = pages[0] ?? (await browser.newPage());
          observePage(page);
          reportStage("configure_page");
          await page.setViewport({ width: 1280, height: 800 });
          reportStage("restore_session");
          await restoreCathayTrustedState(page, config);
          await prepareCathayLoginPage(page, reportStage);
          return page;
        },
      });
      b = prepared.browser;
      page = prepared.value;
    }
    phase = "login";

    if (config.browserSessionId) {
      if (!config.otpChannel) {
        await b.disconnect();
        preserveSession = true;
        throw new CathayOtpChannelRequiredError(
          "請選擇以 Email 或簡訊接收國泰世華驗證碼。",
          config.browserSessionId,
          config.browserSessionExpiresAt!,
        );
      }
      if (!config.otp) {
        await sendCathayOtp(page, config.otpChannel);
        await b.disconnect();
        preserveSession = true;
        throw new CathayOtpRequiredError(
          config.otpChannel === "email"
            ? "國泰世華 Email 驗證碼已寄出，請輸入驗證碼。"
            : "國泰世華簡訊驗證碼已寄出，請輸入驗證碼。",
          config.otpChannel,
        );
      }
      try {
        await submitCathayOtp(page, config.otp);
      } catch (error) {
        if (!(error instanceof CathayOtpInvalidError)) throw error;
        await b.disconnect();
        preserveSession = true;
        throw error;
      }
    } else {
      try {
        await loginCathay(
          page,
          config,
          true,
          reconnectingCaptcha ? undefined : recognizeCaptcha,
          reconnectingCaptcha ? config.captcha : undefined,
        );
      } catch (error) {
        if (!(error instanceof CathayVerificationRequiredError)) throw error;
        const sessionId = b.sessionId();
        const expiresAt = new Date(
          Date.now() + OTP_SESSION_TTL_MS,
        ).toISOString();
        await b.disconnect();
        preserveSession = true;
        throw new CathayOtpChannelRequiredError(
          "國泰世華要求額外驗證，請選擇 Email 或簡訊接收驗證碼。",
          sessionId,
          expiresAt,
        );
      }
    }

    reportSyncProgress("fetching");
    console.log("[cathaybk] collecting deposit accounts");
    // 每個階段都從導覽開始；暫時性載入逾時在同一登入工作階段內重跑一次。
    const activePage = page;
    const retryStep = <T>(step: string, run: () => Promise<T>) =>
      retryPostLoginStep({ connectorId: "cathaybk", step }, run);
    phase = "deposits";
    const deposits = await queryItem(
      "deposit",
      () =>
        retryStep("deposits", () => scrapeDeposits(activePage, syncWindowDays)),
      {
        bankAccounts: [],
        bankBalanceSnapshots: [],
        bankTransactions: [],
        creditCardBills: [],
      },
    );

    phase = "foreign_deposits";
    const foreignDeposits = await queryItem(
      "foreign",
      () =>
        retryStep("foreign_deposits", () => scrapeForeignDeposits(activePage)),
      { bankAccounts: [], bankBalanceSnapshots: [] },
    );

    console.log("[cathaybk] collecting credit cards");
    phase = "credit_cards";
    const cards = await queryItem(
      "credit",
      () => retryStep("credit_cards", () => scrapeCreditCards(activePage)),
      {
        bankAccounts: [],
        bankBalanceSnapshots: [],
        bankTransactions: [],
        creditCardBills: [],
      },
    );

    phase = "loans";
    const loans = await queryItem(
      "loan",
      () => retryStep("loans", () => scrapeLoans(activePage)),
      {
        bankAccounts: [],
        bankBalanceSnapshots: [],
        loanOverviewComplete: false,
        bankTransactions: [],
        creditCardBills: [],
      },
    );

    if (!loans.loanOverviewComplete) failedItem("loan");
    phase = "logout";
    const trustedState = await captureCathayTrustedState(page);
    await logoutCathay(page);
    loggedOut = true;

    return {
      bankAccounts: [
        ...deposits.bankAccounts,
        ...foreignDeposits.bankAccounts,
        ...cards.bankAccounts,
        ...loans.bankAccounts,
      ],
      bankBalanceSnapshots: [
        ...deposits.bankBalanceSnapshots,
        ...foreignDeposits.bankBalanceSnapshots,
        ...cards.bankBalanceSnapshots,
        ...loans.bankBalanceSnapshots,
      ],
      bankTransactions: [
        ...deposits.bankTransactions,
        ...cards.bankTransactions,
      ],
      creditCardBills: cards.creditCardBills,
      loanOverviewComplete: loans.loanOverviewComplete,
      freshCookies: trustedState.sessionCookies,
      sessionExpiresAt: trustedState.sessionExpiresAt,
    };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "cathaybk_scrape_failed",
        errorType: error instanceof Error ? error.name : "UNKNOWN_ERROR",
        phase,
        currentUrl: page ? safeCathayDiagnosticUrl(page.url()) : undefined,
      }),
    );
    throw error;
  } finally {
    if (!preserveSession && b) {
      try {
        if (!loggedOut && page) {
          // Always logout so next run doesn't hit the "未完成正常的登出" interstitial
          await logoutCathay(page);
        }
      } finally {
        await closeBrowserSession(browserBinding, b);
      }
    }
  }
}

async function logoutCathay(page: Pick<Page, "goto">) {
  console.log("[cathaybk] logging out");
  await page
    .goto("https://www.cathaybk.com.tw/OnlineBanking/Logout/Index", {
      waitUntil: "networkidle2",
      timeout: 30_000,
    })
    .catch(() => null);
}

type CathayTrustedStatePage = Pick<Page, "setCookie">;

export async function restoreCathayTrustedState(
  page: CathayTrustedStatePage,
  config: Pick<CathaybkConfig, "sessionCookies">,
) {
  const cookies = parseCathayCookies(config.sessionCookies);
  if (cookies.length === 0) return false;

  await page.setCookie(...cookies);

  return true;
}

export async function captureCathayTrustedState(page: Pick<Page, "cookies">) {
  const cookies = (
    await page.cookies(
      LOGIN_URL,
      DEPOSIT_OVERVIEW_URL,
      CREDIT_CARD_OVERVIEW_URL,
    )
  ).filter(isCathayCookie);
  const expires = cookies
    .map((cookie) => cookie.expires)
    .filter((value): value is number => typeof value === "number" && value > 0);

  return {
    sessionCookies: JSON.stringify(cookies),
    sessionExpiresAt:
      expires.length > 0
        ? new Date(Math.max(...expires) * 1000).toISOString()
        : undefined,
  };
}

function parseCathayCookies(value: string | undefined): CookieParam[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isCathayCookie).map((cookie) => ({ ...cookie }));
  } catch {
    return [];
  }
}

function isCathayCookie(value: unknown): value is CookieParam {
  if (!value || typeof value !== "object") return false;
  const cookie = value as Partial<CookieParam>;
  if (typeof cookie.name !== "string" || typeof cookie.value !== "string") {
    return false;
  }
  const domain = String(cookie.domain ?? "")
    .replace(/^\./, "")
    .toLowerCase();
  return (
    cookie.name === "CUB.eBank.DeviceId" &&
    (domain === "cathaybk.com.tw" || domain.endsWith(".cathaybk.com.tw"))
  );
}

/** 人工驗證碼：開啟登入頁並還原信任裝置狀態，擷取圖形驗證碼後保留 Browser session。 */
export async function prepareCathayCaptcha(
  browserBinding: Fetcher | undefined,
  config: CathaybkConfig,
): Promise<PreparedCathayCaptcha> {
  if (!config.userId || !config.account || !config.password) {
    throw new CathayManualCaptchaRejectedError(
      "請先填寫身分證字號、用戶代號與網銀密碼。",
    );
  }
  if (!browserBinding) {
    throw new Error("Cathay United Bank requires the BROWSER binding.");
  }

  let b: Browser | undefined;
  let preserved = false;
  try {
    const prepared = await prepareBrowserLoginWithRetry({
      binding: browserBinding,
      connectorId: "cathaybk",
      launchOptions: { keep_alive: CAPTCHA_SESSION_TTL_MS },
      prepare: async (browser, observePage, _signal, _attempt, reportStage) => {
        const pages = await browser.pages();
        const page = pages[0] ?? (await browser.newPage());
        observePage(page);
        reportStage("configure_page");
        await page.setViewport({ width: 1280, height: 800 });
        reportStage("restore_session");
        await restoreCathayTrustedState(page, config);
        await prepareCathayLoginPage(page, reportStage);
        reportStage("captcha");
        if (!(await page.$("#ImageCheckCode"))) {
          throw new CathayNoCaptchaRequiredError();
        }
        return readCathayCaptchaImage(page, "");
      },
    });
    b = prepared.browser;
    const sessionId = b.sessionId();
    await b.disconnect();
    preserved = true;
    return {
      browserSessionId: sessionId,
      browserSessionExpiresAt: new Date(
        Date.now() + CAPTCHA_SESSION_TTL_MS,
      ).toISOString(),
      captchaDigitCount: CAPTCHA_DIGIT_COUNT,
      captchaImage: prepared.value.dataUrl,
    };
  } finally {
    if (!preserved && b) {
      await closeBrowserSession(browserBinding, b);
    }
  }
}

async function connectCathayBrowser(
  browserBinding: Fetcher,
  sessionId: string,
  onExpired: () => Error = () => new CathayOtpSessionExpiredError(),
): Promise<Browser> {
  const sessions = await puppeteer.sessions(browserBinding).catch(() => []);
  const session = sessions.find(
    (candidate) => candidate.sessionId === sessionId,
  );
  if (!session) throw onExpired();
  try {
    return await connectBrowserWithCancellation(browserBinding, sessionId);
  } catch {
    throw onExpired();
  }
}

// Puppeteer 在送出滑鼠事件前檢查遮擋。只有此錯誤能確定尚未點擊。
async function clickCathayLoginControl(
  stage: string,
  click: () => Promise<void>,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await click();
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !/^Node is covered by <[^>]+> at the click point$/.test(error.message)
      )
        throw error;
      if (attempt === 4) {
        throw new Error(`國泰網銀「${stage}」時畫面仍被遮住，請稍後再試。`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export async function sendCathayOtp(
  page: Pick<Page, "click" | "evaluate" | "waitForSelector">,
  channel: "email" | "sms",
) {
  const selector = channel === "email" ? "#js-otp-email-send" : "#js-otp-send";
  await page.evaluate((selectedChannel) => {
    const selector =
      selectedChannel === "email" ? "#js-otp-email-send" : "#js-otp-send";
    const target = document.querySelector<HTMLElement>(selector);
    if (!target) return;
    const rect = target.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return;
    const expectedText =
      selectedChannel === "email" ? /Email|電子信箱/i : /簡訊|手機/;
    const toggles = Array.from(
      document.querySelectorAll<HTMLElement>(".js-otp-change-view"),
    );
    (
      toggles.find((toggle) => expectedText.test(toggle.innerText)) ??
      toggles[0]
    )?.click();
  }, channel);
  await page.waitForSelector(selector, { visible: true, timeout: 15_000 });
  await clickCathayLoginControl("發送驗證碼", () => page.click(selector));
  await page.waitForSelector(
    '.js-otp-view input:not([type="hidden"]), .login-otp input:not([type="hidden"]), input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name*="otp" i], input[id*="otp" i], input[placeholder*="後6位數字"]',
    { timeout: 15_000 },
  );
}

export async function submitCathayOtp(
  page: Pick<
    Page,
    | "click"
    | "cookies"
    | "evaluate"
    | "type"
    | "url"
    | "waitForFunction"
    | "waitForNavigation"
  >,
  otp: string,
) {
  const otpMatch = otp
    .trim()
    .toUpperCase()
    .match(/^(?:[A-Z]{2,8}-)?(\d{4,8})$/);
  if (!otpMatch) {
    throw new CathayOtpInvalidError(
      "請輸入驗證碼後 4 至 8 位數字；英文前綴可省略。",
    );
  }
  const normalizedOtp = otpMatch[1];

  const selectors = await page.evaluate((submitLabelPatternSource) => {
    const submitLabelPattern = new RegExp(submitLabelPatternSource);
    const visible = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      return !element.hidden && rect.width > 0 && rect.height > 0;
    };
    const inputs = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '.js-otp-view input:not([type="hidden"]), .login-otp input:not([type="hidden"]), input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[placeholder*="後6位數字"]',
      ),
    );
    const input =
      inputs.find(
        (candidate) =>
          visible(candidate) && /後\s*6\s*位數字/.test(candidate.placeholder),
      ) ??
      inputs.find(
        (candidate) =>
          visible(candidate) &&
          candidate.maxLength >= 4 &&
          candidate.maxLength <= 8,
      ) ??
      inputs.find(visible);
    if (input) input.dataset.cathayOtpInput = "true";

    const verificationRoot =
      input?.closest<HTMLElement>("form, [role='dialog'], main, section") ??
      document;
    const controls = Array.from(
      verificationRoot.querySelectorAll<HTMLElement>(
        'button, input[type="submit"], input[type="button"], [role="button"]',
      ),
    );
    const submit = controls.find((candidate) => {
      const text = `${candidate.textContent ?? ""} ${candidate.getAttribute("value") ?? ""}`;
      return visible(candidate) && submitLabelPattern.test(text);
    });
    if (submit) submit.dataset.cathayOtpSubmit = "true";

    const trustCheckbox = Array.from(
      document.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"], input[type="radio"]',
      ),
    ).find((candidate) => {
      const explicitLabel = candidate.id
        ? document.querySelector<HTMLLabelElement>(
            `label[for="${CSS.escape(candidate.id)}"]`,
          )?.innerText
        : "";
      const context = `${explicitLabel ?? ""} ${candidate.parentElement?.innerText ?? ""}`;
      return (
        /加入.*信任|信任.*裝置|常用.*裝置|記住.*裝置/.test(context) &&
        !/不要|取消|移除/.test(context)
      );
    });
    if (trustCheckbox && !trustCheckbox.checked) trustCheckbox.click();
    return { hasInput: Boolean(input), hasSubmit: Boolean(submit) };
  }, OTP_SUBMIT_LABEL_PATTERN.source);

  if (!selectors.hasInput) {
    throw new CathayVerificationRequiredError(
      "國泰世華驗證頁面格式已變更，找不到驗證碼輸入欄。",
    );
  }
  if (!selectors.hasSubmit) {
    throw new CathayVerificationRequiredError(
      "國泰世華驗證頁面格式已變更，找不到「確定」按鈕。",
    );
  }

  await clickCathayLoginControl("輸入驗證碼", () =>
    page.click('[data-cathay-otp-input="true"]', { count: 3 }),
  );
  await page.type('[data-cathay-otp-input="true"]', normalizedOtp);
  const verificationResult = Promise.race([
    page
      .waitForNavigation({
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      })
      .catch(() => null),
    page
      .waitForFunction(
        () =>
          ((window.location.href.includes("/OnlineBanking/") ||
            window.location.pathname.replace(/\/+$/, "").toLowerCase() ===
              "/mybank/quicklinks/home") &&
            document.querySelector('[data-cathay-otp-input="true"]') ===
              null) ||
          /登入安全再升級|立即啟用|信任裝置|設定裝置名稱|確定加入|啟用成功/.test(
            (document.body?.innerText ?? "").replace(/\s+/g, ""),
          ) ||
          /驗證碼.*(錯誤|失敗|逾時)/.test(document.body?.innerText ?? ""),
        { timeout: 45_000 },
      )
      .catch(() => null),
  ]);
  await clickCathayLoginControl("確認驗證碼", () =>
    page.click('[data-cathay-otp-submit="true"]'),
  );
  await verificationResult;
  const verified = await page.evaluate(() => {
    const normalizedText = (document.body?.innerText ?? "").replace(/\s+/g, "");
    // 國泰登入後可能停在 /MyBank/Quicklinks/Home（例如密碼逾半年未更新的提醒）。
    return (
      ((window.location.href.includes("/OnlineBanking/") ||
        window.location.pathname.replace(/\/+$/, "").toLowerCase() ===
          "/mybank/quicklinks/home") &&
        document.querySelector('[data-cathay-otp-input="true"]') === null) ||
      /登入安全再升級|立即啟用|信任裝置|設定裝置名稱|確定加入|啟用成功/.test(
        normalizedText,
      )
    );
  });
  if (!verified) {
    throw new CathayOtpInvalidError();
  }
  const trustedDeviceReady = await completeCathayTrustedDeviceSetup(page);
  if (!trustedDeviceReady) {
    throw new CathayVerificationRequiredError(
      "國泰世華已通過 OTP，但未完成加入信任裝置。",
    );
  }
}

/** 密碼逾半年未更新時，國泰會在 OTP 後先顯示提醒頁，擋住後續的信任裝置設定。 */
export async function dismissCathayPasswordNoticeIfPresent(
  page: Pick<Page, "click" | "evaluate" | "waitForFunction">,
) {
  const found = await page.evaluate(() => {
    const normalizedText = (document.body?.innerText ?? "").replace(/\s+/g, "");
    if (!/密碼已超過.*未更新/.test(normalizedText)) return false;
    const skip = Array.from(
      document.querySelectorAll<HTMLElement>(
        'a, button, input[type="button"], [role="button"]',
      ),
    ).find((control) => {
      const rect = control.getBoundingClientRect();
      const text = `${control.textContent ?? ""} ${control.getAttribute("value") ?? ""}`;
      return rect.width > 0 && rect.height > 0 && /暫不變更/.test(text);
    });
    if (skip) skip.dataset.cathayPasswordNoticeSkip = "true";
    return Boolean(skip);
  });
  if (!found) return false;

  console.log("[cathaybk] dismissing password change notice");
  await clickCathayLoginControl("略過密碼提醒", () =>
    page.click('[data-cathay-password-notice-skip="true"]'),
  );
  await page
    .waitForFunction(
      () =>
        !/密碼已超過.*未更新/.test(
          (document.body?.innerText ?? "").replace(/\s+/g, ""),
        ),
      { timeout: 15_000 },
    )
    .catch(() => null);
  return true;
}

/** CUB.eBank.DeviceId 可能是 HttpOnly，document.cookie 看不到，需以 CDP 讀取。 */
async function hasCathayDeviceIdCookie(page: Pick<Page, "cookies">) {
  const cookies = await page
    .cookies(LOGIN_URL, DEPOSIT_OVERVIEW_URL, CREDIT_CARD_OVERVIEW_URL)
    .catch(() => []);
  return cookies.some(isCathayCookie);
}

export async function completeCathayTrustedDeviceSetup(
  page: Pick<
    Page,
    "click" | "cookies" | "evaluate" | "type" | "waitForFunction"
  >,
) {
  await dismissCathayPasswordNoticeIfPresent(page);
  await page
    .waitForFunction(
      () =>
        document.cookie.includes("CUB.eBank.DeviceId=") ||
        /登入安全再升級|立即啟用|信任裝置|設定裝置名稱|裝置名稱|確定加入|啟用成功/.test(
          (document.body?.innerText ?? "").replace(/\s+/g, ""),
        ),
      { timeout: 15_000 },
    )
    .catch(() => null);

  const findStep = () =>
    page.evaluate(
      (patterns) => {
        const trustContextPattern = new RegExp(patterns.context);
        const trustConfirmPattern = new RegExp(patterns.confirm);
        const visible = (element: HTMLElement) => {
          const rect = element.getBoundingClientRect();
          return !element.hidden && rect.width > 0 && rect.height > 0;
        };
        const trustDialog = Array.from(
          document.querySelectorAll<HTMLElement>(
            '[role="dialog"], [aria-modal="true"]',
          ),
        ).find(
          (dialog) =>
            visible(dialog) &&
            trustContextPattern.test(
              (dialog.innerText ?? "").replace(/\s+/g, ""),
            ),
        );
        const trustRoot =
          trustDialog ??
          (trustContextPattern.test(
            (document.body?.innerText ?? "").replace(/\s+/g, ""),
          )
            ? document.body
            : null);
        const controls = Array.from(
          trustRoot?.querySelectorAll<HTMLElement>(
            'button, a, input[type="button"], input[type="submit"], [role="button"]',
          ) ?? [],
        );
        const textOf = (element: HTMLElement) =>
          `${element.textContent ?? ""} ${element.getAttribute("value") ?? ""}`
            .replace(/\s+/g, "")
            .trim();
        const next = controls.find(
          (control) =>
            visible(control) &&
            /立即啟用|啟用信任裝置|加入信任裝置|設定信任裝置/.test(
              textOf(control),
            ),
        );
        if (next) next.dataset.cathayTrustNext = "true";

        const inputs = Array.from(
          trustRoot?.querySelectorAll<HTMLInputElement>(
            'input:not([type="hidden"]):not([type="password"])',
          ) ?? [],
        );
        const nameInput = inputs.find((input) => {
          const explicitLabel = input.id
            ? document.querySelector<HTMLLabelElement>(
                `label[for="${CSS.escape(input.id)}"]`,
              )?.innerText
            : "";
          const context = [
            input.name,
            input.placeholder,
            input.getAttribute("aria-label"),
            explicitLabel,
            input.parentElement?.innerText,
          ]
            .filter(Boolean)
            .join(" ");
          return (
            visible(input) &&
            /裝置名稱|裝置暱稱|方便記憶的裝置名稱/.test(context)
          );
        });
        if (nameInput) nameInput.dataset.cathayTrustName = "true";

        const confirm = controls.find(
          (control) =>
            visible(control) && trustConfirmPattern.test(textOf(control)),
        );
        if (confirm) confirm.dataset.cathayTrustConfirm = "true";

        return {
          hasNext: Boolean(next),
          hasNameInput: Boolean(nameInput),
          hasConfirm: Boolean(confirm),
          success:
            document.cookie.includes("CUB.eBank.DeviceId=") ||
            /啟用成功|已加入信任裝置/.test(
              (document.body?.innerText ?? "").replace(/\s+/g, ""),
            ),
        };
      },
      {
        context: TRUST_DEVICE_CONTEXT_PATTERN.source,
        confirm: TRUST_DEVICE_CONFIRM_PATTERN.source,
      },
    );

  let step = await findStep();
  if (step.hasNext) {
    await clickCathayLoginControl("設定信任裝置", () =>
      page.click('[data-cathay-trust-next="true"]'),
    );
    await page
      .waitForFunction(
        () =>
          /設定裝置名稱|裝置名稱|確定加入/.test(
            (document.body?.innerText ?? "").replace(/\s+/g, ""),
          ),
        { timeout: 15_000 },
      )
      .catch(() => null);
    step = await findStep();
  }

  if (!step.hasNameInput && !step.hasConfirm) {
    if (step.success || (await hasCathayDeviceIdCookie(page))) return true;
    console.warn(
      JSON.stringify({
        event: "cathaybk_trusted_device_not_detected",
        currentPath: await page
          .evaluate(() => window.location.pathname)
          .catch(() => "unknown"),
      }),
    );
    return false;
  }
  if (!step.hasNameInput || !step.hasConfirm) {
    console.warn(
      JSON.stringify({
        event: "cathaybk_trusted_device_controls_missing",
        hasNext: step.hasNext,
        hasNameInput: step.hasNameInput,
        hasConfirm: step.hasConfirm,
      }),
    );
    throw new CathayVerificationRequiredError(
      "國泰世華已通過 OTP，但無法完成信任裝置設定。",
    );
  }

  await clickCathayLoginControl("輸入裝置名稱", () =>
    page.click('[data-cathay-trust-name="true"]', { count: 3 }),
  );
  await page.type('[data-cathay-trust-name="true"]', TRUSTED_DEVICE_NAME);
  await clickCathayLoginControl("確認信任裝置", () =>
    page.click('[data-cathay-trust-confirm="true"]'),
  );
  await page
    .waitForFunction(
      () =>
        document.cookie.includes("CUB.eBank.DeviceId=") ||
        /啟用成功|已加入信任裝置/.test(
          (document.body?.innerText ?? "").replace(/\s+/g, ""),
        ),
      { timeout: 15_000 },
    )
    .catch(() => null);
  const confirmed = await page.evaluate(() => {
    const normalizedText = (document.body?.innerText ?? "").replace(/\s+/g, "");
    return (
      document.cookie.includes("CUB.eBank.DeviceId=") ||
      /啟用成功|已加入信任裝置/.test(normalizedText)
    );
  });
  return confirmed || hasCathayDeviceIdCookie(page);
}

export type CathayLoginPage = Pick<
  Page,
  | "$"
  | "click"
  | "evaluate"
  | "goto"
  | "on"
  | "type"
  | "url"
  | "waitForFunction"
  | "waitForSelector"
>;

function safeCathayDiagnosticUrl(value: string) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-url";
  }
}

function safeCathayDiagnosticOrigin(value: string) {
  try {
    return new URL(value).origin;
  } catch {
    return "invalid-origin";
  }
}

function safeCathayDiagnosticMessage(value: string, secrets: string[] = []) {
  let sanitized = value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => safeCathayDiagnosticUrl(url))
    .replace(/[A-Za-z0-9_-]{16,}/g, "[redacted]");
  for (const secret of secrets) {
    if (secret) sanitized = sanitized.split(secret).join("[redacted]");
  }
  return sanitized.slice(0, 240);
}

function attachCathaySafeDiagnostics(
  page: CathayLoginPage,
  config: CathaybkConfig,
) {
  const ignoredAbortedOrigins = new Set([
    "https://ad.doubleclick.net",
    "https://analytics.google.com",
    "https://cathayunitedbank.tt.omtrdc.net",
    "https://faro-collector-prod-ap-southeast-1.grafana.net",
    "https://www.google.com",
  ]);
  const recordedResponses = new Set<string>();
  const recordedFailures = new Set<string>();
  const secrets = [
    config.userId,
    config.account,
    config.password,
    config.otp,
  ].filter((value): value is string => Boolean(value));

  page.on("pageerror", (error) => {
    const errorType = error instanceof Error ? error.name : typeof error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const diagnostic = JSON.stringify({
      event: "cathaybk_page_error",
      errorType,
      message: safeCathayDiagnosticMessage(errorMessage, secrets),
    });
    if (errorType === "ReferenceError" && errorMessage.includes("getMbox")) {
      console.warn(diagnostic);
      return;
    }
    console.error(diagnostic);
  });
  page.on("requestfailed", (request) => {
    const origin = safeCathayDiagnosticOrigin(request.url());
    const errorText = safeCathayDiagnosticMessage(
      request.failure()?.errorText ?? "unknown",
      secrets,
    );
    if (errorText === "net::ERR_ABORTED" && ignoredAbortedOrigins.has(origin)) {
      return;
    }
    const key = `${origin}:${errorText}`;
    if (recordedFailures.size >= 20 || recordedFailures.has(key)) return;
    recordedFailures.add(key);
    console.warn(
      JSON.stringify({
        event: "cathaybk_request_failed",
        origin,
        errorText,
      }),
    );
  });
  page.on("response", (response) => {
    const status = response.status();
    if (status < 400) return;
    const origin = safeCathayDiagnosticOrigin(response.url());
    const key = `${origin}:${status}`;
    if (recordedResponses.size >= 20 || recordedResponses.has(key)) return;
    recordedResponses.add(key);
    console.warn(
      JSON.stringify({
        event: "cathaybk_http_error",
        origin,
        status,
      }),
    );
  });
}

async function logCathayLoginTimeout(page: CathayLoginPage, error: unknown) {
  const state = await page
    .evaluate(() => ({
      customerIdCleared:
        (document.querySelector<HTMLInputElement>("#CustID")?.value ?? "") ===
        "",
      userIdCleared:
        (document.querySelector<HTMLInputElement>("#UserIdKeyin")?.value ??
          "") === "",
      passwordCleared:
        (document.querySelector<HTMLInputElement>("#PasswordKeyin")?.value ??
          "") === "",
      encryptedUserIdReady: Boolean(
        document.querySelector<HTMLInputElement>("#UserId")?.value,
      ),
      encryptedPasswordReady: Boolean(
        document.querySelector<HTMLInputElement>("#Password")?.value,
      ),
      formMarkedSubmitting:
        (window as typeof window & { blnSubmit?: boolean }).blnSubmit === true,
      hasVisibleValidation: Array.from(
        document.querySelectorAll<HTMLElement>(
          ".control-group.was-validated .error-msg",
        ),
      ).some((element) => element.innerText.trim() !== ""),
    }))
    .catch(() => null);

  console.error(
    JSON.stringify({
      event: "cathaybk_login_wait_failed",
      errorType: error instanceof Error ? error.name : "UNKNOWN_ERROR",
      currentUrl: safeCathayDiagnosticUrl(page.url()),
      state,
    }),
  );
}

async function dismissInterstitialIfPresent(
  page: CathayLoginPage,
): Promise<boolean> {
  const hasWarning = await page
    .evaluate(() => document.body.innerText.includes("未完成正常的登出程序"))
    .catch(() => false);
  if (hasWarning) {
    console.log("[cathaybk] dismissing logout warning interstitial");
    await page.evaluate(() => {
      const btn = Array.from(
        document.querySelectorAll<HTMLElement>("a, button"),
      ).find((el) => el.textContent?.includes("回登入頁"));
      btn?.click();
    });
    await page.waitForSelector("#CustID", { timeout: 15000 });
  }
  return hasWarning as boolean;
}

/** 登入頁的系統公告在 DOMContentLoaded 後才淡入；最多等這麼久。 */
const CATHAY_SYSTEM_MESSAGE_SHOW_TIMEOUT_MS = 3_000;

export async function dismissCathaySystemMessageIfPresent(
  page: Pick<
    CathayLoginPage,
    "$" | "evaluate" | "waitForFunction" | "waitForSelector"
  >,
): Promise<boolean> {
  // 公告先以 `modal fade` 掛在頁面上，之後才加上 `show` 開始動畫：背景淡入 0.15 秒、對話框
  // 下滑 0.3 秒。Bootstrap 4 在動畫結束前會忽略關閉（`_isTransitioning`）。不能靠指令往返延遲
  // 剛好蓋過這段時間：延遲短時（例如同機的瀏覽器）會在公告出現前就判定沒有公告，或在動畫中
  // 按下「我知道了」而關不掉。所以等對話框動畫結束（transform 回到 none）再操作。
  const shown = await page
    .waitForFunction(
      () => {
        const modal = document.querySelector<HTMLElement>(
          "#divSystemLoginMsgList",
        );
        const dismissed = (
          window as typeof window & { __cathaySystemMessageDismissed?: boolean }
        ).__cathaySystemMessageDismissed;
        if (!modal?.querySelector("button.btn-fill") || dismissed) {
          return "absent";
        }
        const dialog = modal.querySelector<HTMLElement>(".modal-dialog");
        return modal.classList.contains("show") &&
          getComputedStyle(modal).opacity === "1" &&
          (!dialog || getComputedStyle(dialog).transform === "none")
          ? "shown"
          : false;
      },
      { timeout: CATHAY_SYSTEM_MESSAGE_SHOW_TIMEOUT_MS },
    )
    .then(async (handle) => (await handle.jsonValue()) === "shown")
    .catch((error: unknown) => {
      if (error instanceof TimeoutError) return false;
      throw error;
    });
  if (!shown) return false;

  const selector = "#divSystemLoginMsgList.show button.btn-fill";
  let dismissButton = await page.$(selector);
  if (!dismissButton) return false;

  console.log("[cathaybk] dismissing system message modal");
  // ponytail: cap at 20 notices; fail closed if the bank page loops or changes unexpectedly.
  for (let count = 0; count < 20; count++) {
    const buttonText = await dismissButton.evaluate((button) =>
      button.textContent?.replace(/\s+/g, "").trim(),
    );
    if (buttonText !== "下一則" && buttonText !== "我知道了") {
      throw new Error("Cathay system message action changed.");
    }

    const button = dismissButton;
    await clickCathayLoginControl("關閉登入公告", () => button.click());
    if (buttonText === "我知道了") {
      // Bootstrap 在淡出開始時就移除 show，遮罩要等動畫結束才會移除。
      await page.waitForSelector("#divSystemLoginMsgList", {
        hidden: true,
        timeout: 5000,
      });
      await page.waitForSelector(".modal-backdrop", {
        hidden: true,
        timeout: 5000,
      });
      // 同一頁再次檢查時不必再等公告淡入；重新載入頁面後旗標就會消失。
      await page.evaluate(() => {
        (
          window as typeof window & { __cathaySystemMessageDismissed?: boolean }
        ).__cathaySystemMessageDismissed = true;
      });
      return true;
    }

    dismissButton = await page.$(selector);
    if (!dismissButton) {
      throw new Error(
        "Cathay system message list closed before the final notice.",
      );
    }
  }

  throw new Error("Cathay system message list exceeded 20 notices.");
}

export type CathayLoginValidationMessage = { field: string; text: string };

/**
 * 官方 `NormalDataCheck()` 先檢核欄位，再以同步 AJAX（ChkImgCode）檢核圖形驗證碼，
 * 全部通過才送出帳密並回傳 true；未通過時清空欄位、換圖並回傳 false。
 */
export async function submitCathayLoginForm(
  page: Pick<CathayLoginPage, "click" | "evaluate">,
): Promise<{ submitted: boolean; messages: CathayLoginValidationMessage[] }> {
  const result = await page.evaluate(() => {
    const bank = window as typeof window & {
      NormalDataCheck?: () => boolean;
      HideAllValidateMsg?: () => void;
    };
    if (typeof bank.NormalDataCheck !== "function") return null;
    // 清掉上一輪的提示，避免把舊的錯誤訊息當成這次的登入結果。
    bank.HideAllValidateMsg?.();
    const submitted = bank.NormalDataCheck() === true;
    const messages = submitted
      ? []
      : Array.from(
          document.querySelectorAll<HTMLElement>(
            ".control-group.was-validated .error-msg",
          ),
        )
          .map((element) => ({
            field:
              element
                .closest(".control-group")
                ?.querySelector("[data-valid]")
                ?.getAttribute("data-valid") ?? "",
            text: element.innerText.replace(/\s+/g, " ").trim(),
          }))
          .filter((message) => message.text !== "");
    return { submitted, messages };
  });
  if (result) return result;
  await clickCathayLoginControl("送出登入表單", () => page.click(".js-login"));
  return { submitted: true, messages: [] };
}

/** 只有驗證碼檢核明確失敗時可以換圖重試；其他未送出的原因一律停止。 */
export function isCathayCaptchaRejected(
  messages: CathayLoginValidationMessage[],
) {
  return (
    messages.length === 1 &&
    messages[0]!.field === "ImageCheckCode" &&
    messages[0]!.text === "圖形驗證碼輸入錯誤"
  );
}

async function fillCathayCredentials(
  page: CathayLoginPage,
  config: CathaybkConfig,
) {
  await clickCathayLoginControl("輸入身分證字號", () =>
    page.click("#CustID", { count: 3 }),
  );
  await page.type("#CustID", config.userId!.toUpperCase());
  await clickCathayLoginControl("輸入使用者代號", () =>
    page.click("#UserIdKeyin", { count: 3 }),
  );
  await page.type("#UserIdKeyin", config.account!);
  await clickCathayLoginControl("輸入密碼", () =>
    page.click("#PasswordKeyin", { count: 3 }),
  );
  await page.type("#PasswordKeyin", config.password!);
}

/** 從已載入的圖片讀出像素，不重新請求（重新請求會換掉驗證碼）。 */
async function readCathayCaptchaImage(
  page: CathayLoginPage,
  previousSource: string,
) {
  try {
    await page.waitForFunction(
      (previous: string) => {
        const image = document.querySelector<HTMLImageElement>("#ChkCodeImg");
        return Boolean(
          image &&
          image.getAttribute("src") !== previous &&
          image.complete &&
          image.naturalWidth > 0,
        );
      },
      { timeout: 15_000 },
      previousSource,
    );
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
    throw new Error("國泰世華登入頁沒有在期限內顯示圖形驗證碼。");
  }
  const image = await page.evaluate(() => {
    const element = document.querySelector<HTMLImageElement>("#ChkCodeImg");
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!element || !context) return null;
    canvas.width = element.naturalWidth;
    canvas.height = element.naturalHeight;
    context.drawImage(element, 0, 0);
    return {
      source: element.getAttribute("src") ?? "",
      dataUrl: canvas.toDataURL("image/png"),
      width: canvas.width,
      height: canvas.height,
      pixels: Array.from(
        context.getImageData(0, 0, canvas.width, canvas.height).data,
      ),
    };
  });
  if (!image?.dataUrl.split(",")[1] || image.pixels.length === 0) {
    throw new Error("國泰世華登入頁沒有在期限內顯示圖形驗證碼。");
  }
  return image;
}

function cathayUnsubmittedLoginError(
  messages: CathayLoginValidationMessage[],
  config?: Pick<
    CathaybkConfig,
    "userId" | "account" | "password" | "otp" | "captcha"
  >,
) {
  const secrets = config
    ? [
        config.userId,
        config.userId?.toUpperCase(),
        config.account,
        config.password,
        config.otp,
        config.captcha,
      ].filter((value): value is string => Boolean(value))
    : [];
  const reason = safeCathayDiagnosticMessage(
    messages.map((message) => message.text).join("、"),
    secrets,
  );
  return new Error(
    reason
      ? `國泰世華登入頁顯示「${reason.slice(0, 120)}」，未送出登入，已停止同步。`
      : "國泰世華登入頁未送出登入，已停止同步。",
  );
}

/** 人工輸入的驗證碼只使用一次，不重試。 */
async function submitCathayManualLogin(
  page: CathayLoginPage,
  config: CathaybkConfig,
  captcha: string,
) {
  if (!new RegExp(`^\\d{${CAPTCHA_DIGIT_COUNT}}$`).test(captcha)) {
    throw new CathayManualCaptchaRejectedError(
      `請輸入圖片中的 ${CAPTCHA_DIGIT_COUNT} 位數字驗證碼。`,
    );
  }
  await fillCathayCredentials(page, config);
  if (await page.$("#ImageCheckCode")) {
    await clickCathayLoginControl("輸入圖形驗證碼", () =>
      page.click("#ImageCheckCode", { count: 3 }),
    );
    await page.type("#ImageCheckCode", captcha);
  }
  const result = await submitCathayLoginForm(page);
  if (result.submitted) return;
  if (isCathayCaptchaRejected(result.messages)) {
    throw new CathayManualCaptchaRejectedError(
      "國泰世華圖形驗證碼輸入錯誤，請重新取得驗證碼。",
    );
  }
  throw cathayUnsubmittedLoginError(result.messages, config);
}

/**
 * 填入帳密並送出；登入頁有圖形驗證碼時以自動辨識填入。
 * 回傳時登入已實際送出；驗證碼錯誤（尚未送出帳密）依共用政策換圖重試。
 */
async function submitCathayLogin(
  page: CathayLoginPage,
  config: CathaybkConfig,
  recognizeCaptcha: RecognizeCathayCaptcha | undefined,
) {
  const requiresCaptcha = Boolean(await page.$("#ImageCheckCode"));
  if (!requiresCaptcha) {
    await fillCathayCredentials(page, config);
    const result = await submitCathayLoginForm(page);
    if (!result.submitted)
      throw cathayUnsubmittedLoginError(result.messages, config);
    return;
  }
  if (!recognizeCaptcha) {
    throw new CathayAutoCaptchaFailedError(
      "國泰世華登入需要圖形驗證碼，無法使用自動辨識，請改用人工驗證。",
    );
  }

  let previousSource = "";
  await runAutoCaptchaAttempts(
    async () => {
      const image = await readCathayCaptchaImage(page, previousSource);
      previousSource = image.source;
      let answer: string;
      try {
        answer = await recognizeCaptcha(
          await cleanCathayCaptcha(image.pixels, image.width, image.height),
          "image/png",
          CAPTCHA_DIGIT_COUNT,
        );
        if (!new RegExp(`^\\d{${CAPTCHA_DIGIT_COUNT}}$`).test(answer)) {
          throw new CaptchaUnreadableError();
        }
      } catch (error) {
        if (error instanceof CaptchaUnreadableError) {
          await page.evaluate(() => {
            (
              window as typeof window & { RefreshImgChkCode?: () => void }
            ).RefreshImgChkCode?.();
          });
        }
        throw error;
      }

      await fillCathayCredentials(page, config);
      await clickCathayLoginControl("輸入圖形驗證碼", () =>
        page.click("#ImageCheckCode", { count: 3 }),
      );
      await page.type("#ImageCheckCode", answer);
      const result = await submitCathayLoginForm(page);
      if (result.submitted) return;
      // 驗證碼錯誤時銀行已清空欄位並換圖，下一輪重新填寫。
      if (isCathayCaptchaRejected(result.messages)) {
        throw new CathayCaptchaRejectedError();
      }
      throw cathayUnsubmittedLoginError(result.messages, config);
    },
    {
      connectorId: "cathaybk",
      connectorName: "國泰世華",
      isCaptchaRejected: (error) => error instanceof CathayCaptchaRejectedError,
      exhausted: (message) => new CathayAutoCaptchaFailedError(message),
    },
  );
}

export function isCathayAuthenticatedUrl(value: string) {
  try {
    const path = new URL(value).pathname.replace(/\/+$/, "").toLowerCase();
    return (
      path === "/onlinebanking" ||
      path.startsWith("/onlinebanking/") ||
      path === "/mybank/quicklinks/home"
    );
  } catch {
    return false;
  }
}

async function prepareCathayLoginPage(
  page: CathayLoginPage,
  reportStage?: ReportBrowserLoginStage,
) {
  reportStage?.("navigate");
  await page.goto(LOGIN_URL, {
    waitUntil: "domcontentloaded",
    timeout: 15_000,
  });
  reportStage?.("form");
  await dismissInterstitialIfPresent(page);
  await dismissCathaySystemMessageIfPresent(page);
  for (const selector of ["#CustID", "#UserIdKeyin", "#PasswordKeyin"]) {
    await page.waitForSelector(selector, { timeout: 15_000 });
  }
}

export async function loginCathay(
  page: CathayLoginPage,
  config: CathaybkConfig,
  prepared = false,
  recognizeCaptcha?: RecognizeCathayCaptcha,
  manualCaptcha?: string,
) {
  attachCathaySafeDiagnostics(page, config);
  if (!prepared) await prepareCathayLoginPage(page);

  // ponytail: bank shows "未完成正常的登出程序" both on page load AND after clicking login
  // if a prior session didn't log out — retry up to 3 times (人工驗證碼只送一次，不重用)
  const maxAttempts = manualCaptcha !== undefined ? 1 : 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await dismissInterstitialIfPresent(page);
    await dismissCathaySystemMessageIfPresent(page);
    await page.waitForSelector("#CustID", { timeout: 15000 });

    console.log(
      manualCaptcha !== undefined
        ? "[cathaybk] submitting login form with manual captcha"
        : `[cathaybk] submitting login form (attempt ${attempt}/3)`,
    );
    if (manualCaptcha !== undefined) {
      await submitCathayManualLogin(page, config, manualCaptcha);
    } else {
      await submitCathayLogin(page, config, recognizeCaptcha);
    }
    // 確定送出後才等結果；導覽中途開始等待時，waitForFunction 會在新頁面重新檢查。
    const loginResult = page.waitForFunction(
      () => {
        const controlsText = Array.from(
          document.querySelectorAll<HTMLElement>(
            'a, button, input[type="button"], input[type="submit"], [role="button"]',
          ),
        )
          .map((element) =>
            [
              element.textContent,
              element.getAttribute("aria-label"),
              element.getAttribute("value"),
            ]
              .filter(Boolean)
              .join(" "),
          )
          .join(" ");
        const pageText = `${document.body?.innerText ?? ""} ${controlsText}`;
        const normalizedText = pageText.replace(/\s+/g, "");
        const currentPath = window.location.pathname
          .replace(/\/+$/, "")
          .toLowerCase();

        return (
          currentPath === "/onlinebanking" ||
          currentPath.startsWith("/onlinebanking/") ||
          currentPath === "/mybank/quicklinks/home" ||
          document.querySelector(
            ".js-otp-view, #js-otp-send, #js-otp-email-send",
          ) !== null ||
          normalizedText.includes("未完成正常的登出程序") ||
          normalizedText.includes("登入失敗") ||
          normalizedText.includes("錯誤") ||
          (normalizedText.includes("Email驗證") &&
            normalizedText.includes("簡訊驗證"))
        );
      },
      { timeout: 45000 },
    );
    try {
      await loginResult;
    } catch (error) {
      await logCathayLoginTimeout(page, error);
      throw error;
    }

    if (isCathayAuthenticatedUrl(page.url())) {
      console.log("[cathaybk] login succeeded");
      return;
    }

    const requiresAdditionalVerification = await page.evaluate(() => {
      const controlsText = Array.from(
        document.querySelectorAll<HTMLElement>(
          'a, button, input[type="button"], input[type="submit"], [role="button"]',
        ),
      )
        .map((element) =>
          [
            element.textContent,
            element.getAttribute("aria-label"),
            element.getAttribute("value"),
          ]
            .filter(Boolean)
            .join(" "),
        )
        .join(" ");
      const normalizedText =
        `${document.body?.innerText ?? ""} ${controlsText}`.replace(/\s+/g, "");
      return (
        document.querySelector(
          ".js-otp-view, #js-otp-send, #js-otp-email-send",
        ) !== null ||
        (normalizedText.includes("Email驗證") &&
          normalizedText.includes("簡訊驗證"))
      );
    });
    if (requiresAdditionalVerification) {
      throw new CathayVerificationRequiredError(
        "國泰世華要求 Email 或簡訊額外驗證，請先完成人工驗證。",
      );
    }

    const bodyText = await page
      .evaluate(() =>
        document.body.innerText.replace(/\s+/g, " ").trim().slice(0, 300),
      )
      .catch(() => "");

    if (bodyText.includes("未完成正常的登出程序")) {
      if (manualCaptcha !== undefined) {
        await dismissInterstitialIfPresent(page);
        throw new CathayManualCaptchaRejectedError(
          "國泰世華顯示前次未正常登出，請重新取得驗證碼後再試。",
        );
      }
      console.log(
        `[cathaybk] interstitial after login (attempt ${attempt}/3), retrying`,
      );
      continue;
    }

    throw new Error("Cathay United Bank login failed.");
  }

  throw new Error(
    "Cathay United Bank login failed after 3 attempts — persistent dirty session interstitial",
  );
}

// ---- Deposit accounts ----

interface DomAccount {
  acctNo: string;
  accountTypeName: string;
  balance: number;
  availableBalance: number;
  currency: string;
}

async function scrapeDomAccounts(
  page: Page,
): Promise<{ accounts: DomAccount[]; unparsedCount: number }> {
  return page.evaluate(() => {
    const results: Array<{
      acctNo: string;
      accountTypeName: string;
      balance: number;
      availableBalance: number;
      currency: string;
    }> = [];
    let unparsedCount = 0;
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button"),
    );
    for (const btn of buttons) {
      const text = btn.textContent?.trim() ?? "";
      if (!/^\d{10,}$/.test(text)) continue;
      let parsed = false;
      let el: Element | null = btn;
      for (let i = 0; i < 10; i++) {
        el = el?.parentElement ?? null;
        if (!el) break;
        const rowText = (el as HTMLElement).innerText?.trim() ?? "";
        if (rowText.includes("$") && rowText.length < 200) {
          const amounts = rowText.match(/\$([\d,]+)/g) ?? [];
          // 有 $ 但沒有數字（例如 $—）時不能當成 0 元，交由 unparsedCount 使同步失敗。
          if (!amounts[0]) break;
          const parseAmt = (s: string) =>
            parseInt(s.replace(/[$,]/g, ""), 10) || 0;
          results.push({
            acctNo: text,
            accountTypeName:
              rowText
                .split(text)[0]
                ?.replace(/[●\s]+/g, " ")
                .trim() || "臺幣存款",
            balance: parseAmt(amounts[0]),
            availableBalance: amounts[1] ? parseAmt(amounts[1]) : 0,
            currency: "TWD",
          });
          parsed = true;
          break;
        }
      }
      if (!parsed) unparsedCount += 1;
    }
    return { accounts: results, unparsedCount };
  });
}

// Maps lookbackDays to the period dropdown label in the bank UI
function periodLabel(days: number): string {
  if (days <= 30) return "近 30 天";
  if (days <= 90) return "近 90 天";
  return "近 1 年";
}

type CathayCombobox = "account" | "period";

async function chooseCathayComboboxOption(
  page: Page,
  kind: CathayCombobox,
  expected: string,
) {
  const marked = await page.evaluate((target: CathayCombobox) => {
    for (const input of document.querySelectorAll<HTMLInputElement>(
      "input[role='combobox']",
    )) {
      let control: HTMLElement | null = input.parentElement;
      for (let depth = 0; depth < 5 && control; depth += 1) {
        const label = control.innerText.replace(/\s+/g, "");
        if (!label) {
          control = control.parentElement;
          continue;
        }
        if (
          target === "period"
            ? /^近\d+(天|個?月|年)$/.test(label)
            : /\d{10,}/.test(label)
        ) {
          input.dataset.cathayCombobox = target;
          control.dataset.cathayComboboxControl = target;
          return true;
        }
        break;
      }
    }
    return false;
  }, kind);
  if (!marked) {
    throw new Error("國泰世華交易頁面找不到帳號或期間選單，未更新資料。");
  }

  await dismissCathayDetailDialog(page);
  await page.focus(`[data-cathay-combobox="${kind}"]`);
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(
    () =>
      document.querySelectorAll("[role='option'], [id*='-option-']").length > 0,
    { timeout: 5000 },
  );
  const selected = await page.evaluate(
    (target: CathayCombobox, match: string) => {
      const option = Array.from(
        document.querySelectorAll<HTMLElement>(
          "[role='option'], [id*='-option-']",
        ),
      ).find((element) => {
        const text = (element.textContent ?? "").replace(/\s+/g, "");
        return target === "account"
          ? text.match(/\d{10,}/)?.[0] === match
          : text === match.replace(/\s+/g, "");
      });
      option?.click();
      return Boolean(option);
    },
    kind,
    expected,
  );
  if (!selected) {
    throw new Error("國泰世華交易頁面找不到指定帳號或期間，未更新資料。");
  }
  await page.waitForFunction(
    (target: CathayCombobox, match: string) => {
      const text = document
        .querySelector<HTMLElement>(
          `[data-cathay-combobox-control="${target}"]`,
        )
        ?.innerText.replace(/\s+/g, "");
      return target === "account"
        ? text?.match(/\d{10,}/)?.[0] === match
        : text === match.replace(/\s+/g, "");
    },
    { timeout: 5000 },
    kind,
    expected,
  );
}

/**
 * 存款明細頁可能跳出公告對話框（例如 2026-10 的「系統維護公告」）蓋住查詢選單。
 * 只點明確代表「關閉」的按鈕；內容涉及登入、裝置、驗證、授權、密碼或轉帳時一律不點，
 * 交由原本的逾時處理。
 * log 只記固定欄位（是否擋下、實際點的允許按鈕、按鈕數、標題長度、是否為維護公告），
 * 不記對話框原文，避免未預期的對話框把姓名或帳號帶進 log。
 */
async function dismissCathayDetailDialog(page: Page) {
  const result = await page.evaluate(() => {
    const dialogs = Array.from(
      document.querySelectorAll<HTMLElement>(
        "[role='dialog'], [aria-modal='true'], .modal.show, .modal.in",
      ),
    ).filter((element) => element.offsetParent !== null);
    const dialog = dialogs[0];
    if (!dialog) return null;
    const text = dialog.innerText.replace(/\s+/g, "");
    const title = (dialog.innerText.trim().split("\n")[0] ?? "").trim();
    const summary = {
      buttonCount: 0,
      titleLength: title.length,
      maintenanceNotice: /維護公告/.test(title),
    };
    const buttons = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        "button, a[role='button'], [role='button']",
      ),
    );
    const labels = buttons.map((button) =>
      (button.innerText || button.getAttribute("aria-label") || "")
        .replace(/\s+/g, "")
        .slice(0, 10),
    );
    summary.buttonCount = buttons.length;
    if (/登入|裝置|驗證|授權|接管|密碼|轉帳/.test(text)) {
      return { ...summary, clicked: null, blocked: true };
    }
    // 「下次再提醒」只關閉公告；「不要再顯示」會改帳戶偏好，不點。
    const allowed = [
      "我知道了",
      "知道了",
      "關閉",
      "我已了解",
      "了解",
      "下次再提醒",
      "×",
      "close",
      "Close",
    ];
    const index = labels.findIndex((label) => allowed.includes(label));
    if (index < 0) return { ...summary, clicked: null, blocked: false };
    buttons[index]!.click();
    return { ...summary, clicked: labels[index], blocked: false };
  });
  if (!result) return;
  console.warn(JSON.stringify({ event: "cathaybk_detail_dialog", ...result }));
  if (result.clicked) {
    await page
      .waitForFunction(
        () =>
          !Array.from(
            document.querySelectorAll<HTMLElement>(
              "[role='dialog'], [aria-modal='true'], .modal.show, .modal.in",
            ),
          ).some((element) => element.offsetParent !== null),
        { timeout: 5000 },
      )
      .catch(() => {
        // 公告仍蓋著選單時繼續操作只會再逾時，直接中止並說明原因。
        throw new Error("國泰世華明細頁公告未能關閉，未更新資料。");
      });
  }
}

function assertCathayNotLoggedOut(page: Pick<Page, "url">) {
  if (page.url().toLowerCase().includes("/logout/")) {
    throw new Error("國泰世華資料查詢時被登出，未更新資料。");
  }
}

async function settleCathayDepositSelectors(
  page: Page,
  action: () => Promise<void>,
) {
  const pending = new Set<HTTPRequest>();
  let lastActivity = Date.now();
  let failed = false;
  const onRequest = (request: HTTPRequest) => {
    if (request.method() !== "POST" || !request.url().includes(API_DEPOSIT_TX))
      return;
    pending.add(request);
    lastActivity = Date.now();
  };
  const onFinished = (request: HTTPRequest) => {
    if (pending.delete(request)) lastActivity = Date.now();
  };
  const onFailed = (request: HTTPRequest) => {
    if (pending.has(request)) failed = true;
    onFinished(request);
  };
  page.on("request", onRequest);
  page.on("requestfinished", onFinished);
  page.on("requestfailed", onFailed);
  try {
    await action();
    const deadline = Date.now() + 10000;
    while (pending.size > 0 || Date.now() - lastActivity < 500) {
      if (Date.now() >= deadline) {
        throw new Error("國泰世華存款選單查詢尚未完成，未更新資料。");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assertCathayNotLoggedOut(page);
    if (failed) throw new Error("國泰世華存款選單查詢失敗，未更新資料。");
  } finally {
    page.off("request", onRequest);
    page.off("requestfinished", onFinished);
    page.off("requestfailed", onFailed);
  }
}

async function readCathayQueryResponse(
  page: Page,
  api: string,
  action: () => Promise<void>,
  timeout = 30000,
) {
  let query: HTTPRequest | undefined;
  const onRequest = (request: HTTPRequest) => {
    if (!query && request.method() === "POST" && request.url().includes(api)) {
      query = request;
    }
  };
  const controller = new AbortController();
  page.on("request", onRequest);
  try {
    // Register both listeners before the action. A response from an older
    // request cannot satisfy this wait, even when its datas array is empty.
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.request() === query, {
        timeout,
        signal: controller.signal,
      }),
      action(),
    ]);
    assertCathayNotLoggedOut(page);
    return response;
  } finally {
    controller.abort();
    page.off("request", onRequest);
  }
}

async function readCathayQueryResponses(
  page: Page,
  requiredApis: string[],
  optionalApis: string[],
  action: () => Promise<void>,
  timeout = 30000,
  optionalTimeout = 8000,
) {
  const apis = [...requiredApis, ...optionalApis];
  const queries = new Map<string, HTTPRequest>();
  const onRequest = (request: HTTPRequest) => {
    if (request.method() !== "POST") return;
    const api = apis.find((candidate) => request.url().includes(candidate));
    if (api && !queries.has(api)) queries.set(api, request);
  };
  const controller = new AbortController();
  page.on("request", onRequest);
  try {
    const responses = new Map<
      string,
      Awaited<ReturnType<Page["waitForResponse"]>> | undefined
    >();
    const waits = apis.map(async (api) => {
      try {
        const response = await page.waitForResponse(
          (candidate) => candidate.request() === queries.get(api),
          {
            timeout: optionalApis.includes(api) ? optionalTimeout : timeout,
            signal: controller.signal,
          },
        );
        responses.set(api, response);
      } catch (error) {
        if (!optionalApis.includes(api)) throw error;
        responses.set(api, undefined);
      }
    });
    await Promise.all([action(), ...waits]);
    assertCathayNotLoggedOut(page);
    return responses;
  } finally {
    controller.abort();
    page.off("request", onRequest);
  }
}

async function readCathayDepositQuery(
  page: Page,
  accountNumber: string,
  periodDays: number,
  action: () => Promise<void>,
) {
  const response = await readCathayQueryResponse(page, API_DEPOSIT_TX, action);
  let requestBody: unknown;
  try {
    requestBody = JSON.parse(response.request().postData() ?? "");
  } catch {
    throw new Error("國泰世華存款交易查詢不是有效 JSON，未更新資料。");
  }
  assertCathayDepositQuery(requestBody, accountNumber, periodDays);
  if (response.status() !== 200) {
    throw new Error("國泰世華存款交易查詢失敗，未更新資料。");
  }
  return await response.json().catch(() => {
    throw new Error("國泰世華存款交易回應不是有效 JSON，未更新資料。");
  });
}

async function scrapeDeposits(
  page: Page,
  lookbackDays: number,
): Promise<Scraped> {
  const bankAccounts: Scraped["bankAccounts"] = [];
  const bankBalanceSnapshots: Scraped["bankBalanceSnapshots"] = [];
  const bankTransactions: Scraped["bankTransactions"] = [];
  const asOfAt = new Date().toISOString();

  await page.goto(DEPOSIT_OVERVIEW_URL, {
    waitUntil: "networkidle2",
    timeout: 60000,
  });
  console.log("[cathaybk] deposit page opened");
  assertCathayNotLoggedOut(page);

  // 帳戶清單沒出現時不能當成沒有存款帳戶：目前沒有已確認的無帳戶頁面，
  // 逾時視為頁面未載入完成（可由登入後步驟重試重跑），而不是空資料。
  try {
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll("button")).some((b) =>
          /^\d{10,}$/.test(b.textContent?.trim() ?? ""),
        ),
      { timeout: 15000 },
    );
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
    assertCathayNotLoggedOut(page);
    const bodyTextLength = await page
      .evaluate(() => document.body?.innerText.trim().length ?? 0)
      .catch(() => undefined);
    console.warn(
      JSON.stringify({
        event: "cathaybk_deposit_overview_unavailable",
        currentUrl: safeCathayDiagnosticUrl(page.url()),
        bodyTextLength,
      }),
    );
    throw new Error("國泰世華存款總覽沒有載入帳戶清單，未更新資料。", {
      cause: error,
    });
  }

  const { accounts, unparsedCount } = await scrapeDomAccounts(page);
  if (unparsedCount > 0) {
    throw new Error("國泰世華存款總覽有帳戶無法讀取餘額，未更新資料。");
  }
  console.log(`[cathaybk] found ${accounts.length} deposit accounts`);

  for (const acct of accounts) {
    const sourceId = `bank:cathaybk:${acct.acctNo}`;

    bankAccounts.push({
      sourceId,
      institutionName: "國泰世華銀行",
      accountName: depositAccountName(
        acct.accountTypeName,
        acct.acctNo,
        acct.accountTypeName || "國泰臺幣帳戶",
      ),
      accountType: "savings",
      currency: acct.currency,
      raw: acct,
    });

    bankBalanceSnapshots.push({
      accountId: sourceId,
      sourceId: `${sourceId}:${asOfAt}`,
      balance: acct.balance,
      availableBalance: acct.availableBalance || undefined,
      currency: acct.currency,
      asOfAt,
      raw: acct,
    });
  }

  for (const [index, acct] of accounts.entries()) {
    const sourceId = `bank:cathaybk:${acct.acctNo}`;
    if (index === 0) {
      // Consume the page's initial 30-day query before changing selectors.
      const initial = await readCathayDepositQuery(
        page,
        acct.acctNo,
        30,
        async () => {
          const clicked = await page.evaluate((accountNumber: string) => {
            const button = Array.from(document.querySelectorAll("button")).find(
              (button) => button.textContent?.trim() === accountNumber,
            );
            button?.click();
            return Boolean(button);
          }, acct.acctNo);
          if (!clicked) {
            throw new Error("國泰世華存款帳戶無法開啟，未更新資料。");
          }
          await page.waitForSelector("input[role='combobox']", {
            timeout: 15000,
          });
        },
      );
      parseCathayDepositTransactions(initial, acct.acctNo);
    }
    // Track only transfer queries: analytics may keep the page's network busy.
    await settleCathayDepositSelectors(page, async () => {
      assertCathayNotLoggedOut(page);
      if (index > 0) {
        // Stay on the detail page: reopening the overview can end the session.
        await chooseCathayComboboxOption(page, "account", acct.acctNo);
      }
      await chooseCathayComboboxOption(
        page,
        "period",
        periodLabel(lookbackDays),
      );
    });
    assertCathayNotLoggedOut(page);
    const txData = await readCathayDepositQuery(
      page,
      acct.acctNo,
      lookbackDays,
      async () => {
        const clicked = await page.evaluate(() => {
          const button = Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "查詢",
          );
          button?.click();
          return Boolean(button);
        });
        if (!clicked) {
          throw new Error("國泰世華存款交易查詢按鈕不存在，未更新資料。");
        }
      },
    );
    const details = parseCathayDepositTransactions(txData, acct.acctNo);
    console.log(
      `[cathaybk] account ${maskAccountNumber(acct.acctNo)}: ${details.length} tx (period=${periodLabel(lookbackDays)})`,
    );

    appendCathayDepositTransactions(
      bankTransactions,
      details,
      sourceId,
      acct.currency,
    );
  }

  return {
    bankAccounts,
    bankBalanceSnapshots,
    bankTransactions,
    creditCardBills: [],
  };
}

async function scrapeForeignDeposits(page: Page) {
  const response = await readCathayQueryResponse(
    page,
    API_FOREIGN_DEPOSIT_OVERVIEW,
    async () => {
      await page.goto(FOREIGN_DEPOSIT_OVERVIEW_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
    },
    60000,
  );
  if (response.status() !== 200) {
    throw new Error("國泰世華外幣活存查詢失敗，未更新資料。");
  }
  const result = parseCathayForeignDeposits(
    await response.json().catch(() => {
      throw new Error("國泰世華外幣活存回應不是有效 JSON，未更新資料。");
    }),
  );
  console.log(
    JSON.stringify({
      event: "cathaybk_foreign_deposits",
      accountCount: result.bankAccounts.length,
    }),
  );
  return result;
}

export function appendCathayDepositTransactions(
  target: Scraped["bankTransactions"],
  details: CathayDepositTransaction[],
  accountId: string,
  currency: string,
) {
  const seen = new Map<string, number>();
  for (const d of details) {
    const sourceDate = d.txnDateTime ?? d.accountDate;
    const date = normalizeDateStr(sourceDate);
    const authorizedAt = normalizeCathayAuthorizedAt(sourceDate);
    // incomeAmt = money in (positive), expendAmt = money out (positive value = debit)
    const income = typeof d.incomeAmt === "number" ? d.incomeAmt : 0;
    const expend = typeof d.expendAmt === "number" ? d.expendAmt : 0;
    const amount = income > 0 ? income : expend > 0 ? -expend : 0;
    const desc =
      [d.description, d.memo].filter(Boolean).join(" ").trim() ||
      "國泰世華交易";
    // 國泰近期與歷史明細的摘要補位長度不同，僅在識別交易時折疊半形空白。
    const key = [date, accountId, amount, desc.replace(/ {2,}/g, " ")].join(
      ":",
    );
    const occ = (seen.get(key) ?? 0) + 1;
    seen.set(key, occ);
    target.push({
      accountId,
      sourceId: `${key}:${occ}`,
      postedDate: date,
      authorizedAt,
      amount,
      currency,
      description: desc,
      raw: { ...d, duplicateOccurrence: occ },
    });
  }
}

// ---- Credit cards ----

interface HistoryBillItem {
  billDate: string;
  twdAmount: number | null;
  usdAmount: number | null;
  billStatus: string;
}

interface TradeItem {
  consumeDate: string | null;
  transDesc: string;
  amount: number;
  currency: string;
}

interface BillDetailSection {
  detailType: string;
  tradeData: TradeItem[] | null;
}

interface MonthDetail {
  billDate: string;
  twdAmount: number | null;
  sections: BillDetailSection[];
}

function asCathayRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cathayApiContent(value: unknown): Record<string, unknown> | undefined {
  const record = asCathayRecord(value);
  if (!record) return undefined;
  if (!("content" in record)) return record;
  if (record.success !== true || record.returnCode !== "0000") return undefined;
  return asCathayRecord(record.content);
}

function cathayNonNegativeAmount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeCathayBillDate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const source = value.trim();
  const match =
    /^(\d{4})(?:[-/](\d{1,2})[-/](\d{1,2})|(\d{2})(\d{2}))(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      source,
    );
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2] ?? match[4]);
  const day = Number(match[3] ?? match[5]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * `C_BILL_Q_RecentBillInfo` 的自動扣繳狀態（官方前端列舉：Enable／Disable／
 * NotApply／Close）。Enable 且有銀行代碼與末四碼時回傳扣繳帳戶；NotApply 與
 * Disable（官方顯示未設定／扣繳帳號失效）為 null；Close、缺欄或未知值為
 * undefined，保留既有資料。
 */
export function parseCathayAutopayAccount(
  summary: Record<string, unknown>,
): AutopayAccountHint | null | undefined {
  const status = summary.autoDebitStatus;
  if (status === "NotApply" || status === "Disable") return null;
  if (status !== "Enable") return undefined;
  const bankCode =
    typeof summary.autoDebitBankId === "string" &&
    /^\d{3}$/.test(summary.autoDebitBankId)
      ? summary.autoDebitBankId
      : undefined;
  const last4 =
    typeof summary.autoDebitAccountLast4 === "string" &&
    /^\d{4}$/.test(summary.autoDebitAccountLast4)
      ? summary.autoDebitAccountLast4
      : undefined;
  return bankCode && last4 ? { bankCode, last4 } : undefined;
}

export function parseCathayCurrentBills(
  recentBillInfoValue: unknown,
  billInfoValue: unknown,
  latestBillValue: unknown,
  sourceId: string,
) {
  const recentBillInfo = cathayApiContent(recentBillInfoValue);
  const billInfo = cathayApiContent(billInfoValue);
  const latestBill = cathayApiContent(latestBillValue);
  const currencyRows = Array.isArray(billInfo?.currencyBillInfoList)
    ? billInfo.currencyBillInfoList
        .map(asCathayRecord)
        .filter((row): row is Record<string, unknown> => row !== undefined)
    : [];
  const dueDate = normalizeCathayBillDate(latestBill?.dueDate);
  const twdBillDetail = asCathayRecord(latestBill?.twdBillDetail);
  const twdPayStatus = twdBillDetail?.payBillStatus;
  const summaries: Array<{
    currency: string;
    summary: Record<string, unknown>;
  }> = [];

  const twdSummary = asCathayRecord(recentBillInfo?.twBillInfo);
  if (twdSummary) summaries.push({ currency: "TWD", summary: twdSummary });

  const foreignSummary = asCathayRecord(recentBillInfo?.foreignBillInfo);
  const foreignCurrency = foreignSummary?.currency;
  if (
    foreignSummary &&
    typeof foreignCurrency === "string" &&
    /^[A-Z]{3}$/.test(foreignCurrency) &&
    foreignCurrency !== "TWD" &&
    currencyRows.some(
      (row) =>
        row.currency === foreignCurrency &&
        row.currencyDataType === foreignCurrency,
    )
  ) {
    summaries.push({ currency: foreignCurrency, summary: foreignSummary });
  }

  const bankAccounts: Scraped["bankAccounts"] = [];
  const creditCardBills: Scraped["creditCardBills"] = [];
  const autopayAccounts = new Map<string, AutopayAccountHint | null>();
  for (const { currency, summary } of summaries) {
    const matchingRows = currencyRows.filter(
      (row) => row.currency === currency && row.currencyDataType === currency,
    );
    const currentInfo = matchingRows.length === 1 ? matchingRows[0] : undefined;
    const closingDate = normalizeCathayBillDate(recentBillInfo?.recentBillDate);
    if (!closingDate) continue;
    const billingPeriod = closingDate.slice(0, 7);

    const unpaidAmount = cathayNonNegativeAmount(summary.unPaidAmount);
    const paidAmount = cathayNonNegativeAmount(summary.paidAmount);
    const statementAmount =
      unpaidAmount !== undefined && paidAmount !== undefined
        ? unpaidAmount + paidAmount
        : undefined;
    const minimumPayment = cathayNonNegativeAmount(
      currentInfo?.currentMinPaymentAmount,
    );
    const accountId = currency === "TWD" ? sourceId : `${sourceId}:${currency}`;
    const autopayAccount = parseCathayAutopayAccount(summary);
    const autoDebitStatus = summary.autoDebitStatus;
    console.log(
      JSON.stringify({
        event: "cathaybk_card_autopay",
        currency,
        status: ["Close", "NotApply", "Disable", "Enable"].includes(
          String(autoDebitStatus),
        )
          ? autoDebitStatus
          : autoDebitStatus === undefined
            ? "missing"
            : "other",
        result:
          autopayAccount === undefined
            ? "unknown"
            : autopayAccount === null
              ? "unset"
              : "found",
      }),
    );
    if (autopayAccount !== undefined) {
      autopayAccounts.set(accountId, autopayAccount);
    }
    const isPaid =
      currency === "TWD" && twdPayStatus === "Payed"
        ? unpaidAmount !== undefined && unpaidAmount > 0
          ? undefined
          : true
        : unpaidAmount !== undefined && unpaidAmount > 0
          ? false
          : undefined;

    if (currency !== "TWD") {
      bankAccounts.push({
        sourceId: accountId,
        institutionName: "國泰世華銀行",
        accountName: `國泰信用卡外幣帳單（${currency}）`,
        accountType: "credit",
        currency,
        ...(autopayAccount !== undefined ? { autopayAccount } : {}),
        raw: { parentSourceId: sourceId, currency, purpose: "currency_bill" },
      });
    }

    creditCardBills.push({
      accountId,
      sourceId: `${accountId}:bill:${billingPeriod}`,
      billingPeriod,
      statementAmount:
        statementAmount !== undefined && Number.isFinite(statementAmount)
          ? statementAmount
          : undefined,
      minimumPayment,
      paidAmount,
      isPaid,
      paymentDueDate: dueDate,
      statementClosingDate: closingDate,
      currency,
      raw: {
        source: "C_BILL_Q_RecentBillInfo",
        currency,
        recentBillDate: closingDate,
        unPaidAmount: unpaidAmount,
        paidAmount,
        minimumPayment,
        paymentDueDate: dueDate,
        payBillStatus: currency === "TWD" ? twdPayStatus : undefined,
      },
    });
  }

  return { bankAccounts, creditCardBills, autopayAccounts };
}

export function parseCathayHistoryBills(
  bills: HistoryBillItem[],
  sourceId: string,
  recentBillDate?: string | null,
): Scraped["creditCardBills"] {
  const currentPeriodAnchor = normalizeCathayBillDate(recentBillDate);
  const datedBills = bills.flatMap((bill) => {
    const statementClosingDate = normalizeCathayBillDate(bill.billDate);
    if (!statementClosingDate) return [];
    const statementAmount =
      typeof bill.twdAmount === "number" && Number.isFinite(bill.twdAmount)
        ? bill.twdAmount
        : undefined;
    if (
      currentPeriodAnchor &&
      statementClosingDate > currentPeriodAnchor &&
      statementAmount === undefined
    ) {
      return [];
    }
    return [{ bill, statementClosingDate, statementAmount }];
  });
  return datedBills.map(({ bill, statementClosingDate, statementAmount }) => {
    const billingPeriod = statementClosingDate.slice(0, 7);
    return {
      accountId: sourceId,
      sourceId: `${sourceId}:bill:${billingPeriod}`,
      billingPeriod,
      statementAmount,
      statementClosingDate,
      currency: "TWD",
      raw: bill,
    };
  });
}

export function mergeCathayCurrentBills(
  historyBills: Scraped["creditCardBills"],
  currentBills: Scraped["creditCardBills"],
): Scraped["creditCardBills"] {
  const merged = [...historyBills];
  for (const currentBill of currentBills) {
    const index = merged.findIndex(
      (bill) =>
        bill.accountId === currentBill.accountId &&
        bill.billingPeriod === currentBill.billingPeriod &&
        bill.currency === currentBill.currency,
    );
    if (index < 0) {
      merged.push(currentBill);
      continue;
    }
    merged[index] = {
      ...merged[index],
      ...currentBill,
      statementAmount:
        currentBill.statementAmount ?? merged[index].statementAmount,
      minimumPayment: currentBill.minimumPayment,
      paidAmount: currentBill.paidAmount,
      isPaid: currentBill.isPaid,
      paymentDueDate: currentBill.paymentDueDate,
      statementClosingDate: currentBill.statementClosingDate,
      raw: currentBill.raw,
    };
  }
  return merged;
}

/** Parses the Cathay credit card overview (C0101) page text. */
export function parseCathayCardOverview(text: string) {
  const parseAmt = (s: string | undefined) =>
    parseInt((s ?? "").replace(/[^\d]/g, ""), 10) || 0;
  const last4Match = text.match(/卡片末四碼[：:]\s*(\d{4})/);
  const cardNameMatch = text.match(
    /([^\n]+?(?:MasterCard|VISA|JCB|銀聯)[^\n]*)/,
  );
  const limitMatch = text.match(/永久信用額度\s*(?:TWD\s*)?([\d,]+)/);
  const availMatch = text.match(/剩餘可用額度[\s\S]{0,20}?(?:TWD\s*)?([\d,]+)/);
  const dueDateMatch = text.match(
    /繳款截止日[\s\S]{0,10}?(\d{4}[/-]\d{2}[/-]\d{2})/,
  );
  const noPaymentNeeded = text.includes("無需繳費");
  // The current overview shows the latest statement as "臺幣帳單 TWD 12,345"
  // without an 應繳金額 label; keep the older wording as the first choice.
  const unpaidMatch = !noPaymentNeeded
    ? (text.match(
        /(?:應繳|未繳)(?:金額|餘額)?[\s\S]{0,20}?(?:TWD\s*)?([\d,]+)/,
      ) ?? text.match(/臺幣帳單\s*(?:TWD\s*)?([\d,]+)/))
    : null;
  return {
    cardDetected: Boolean(last4Match),
    last4: last4Match?.[1] ?? "",
    cardName: last4Match
      ? `國泰信用卡 末四碼 ${last4Match[1]}`
      : (cardNameMatch?.[1]?.trim() ?? "國泰信用卡"),
    creditLimit: parseAmt(limitMatch?.[1]),
    availableCredit: parseAmt(availMatch?.[1]),
    unpaidAmount: noPaymentNeeded ? 0 : parseAmt(unpaidMatch?.[1]),
    paymentDueDate: dueDateMatch?.[1]?.replace(/\//g, "-") ?? null,
    noPaymentNeeded,
  };
}

export async function scrapeCreditCards(page: Page): Promise<Scraped> {
  const bankAccounts: Scraped["bankAccounts"] = [];
  const bankBalanceSnapshots: Scraped["bankBalanceSnapshots"] = [];
  const bankTransactions: Scraped["bankTransactions"] = [];
  const creditCardBills: Scraped["creditCardBills"] = [];
  const asOfAt = new Date().toISOString();
  // ── C0101: card overview (DOM) ─────────────────────────────────────────
  const overviewResponses = await readCathayQueryResponses(
    page,
    [API_CARD_STATUS],
    [API_CARD_LATEST_BILL],
    async () => {
      await page.goto(CREDIT_CARD_OVERVIEW_URL, {
        waitUntil: "networkidle2",
        timeout: 60000,
      });
    },
    60000,
  );
  const statusResponse = overviewResponses.get(API_CARD_STATUS)!;
  const latestBillResponse = overviewResponses.get(API_CARD_LATEST_BILL);
  console.log("[cathaybk] credit card overview opened");
  if (statusResponse.status() !== 200) {
    throw new Error("國泰世華信用卡狀態查詢失敗，未更新資料。");
  }
  let latestBillContent: Record<string, unknown> | undefined;
  if (latestBillResponse?.status() === 200) {
    const latestBillPayload = await latestBillResponse.json().catch(() => null);
    latestBillContent = cathayApiContent(latestBillPayload);
  }
  const cardStatus = parseCathayCardStatus(
    await statusResponse.json().catch(() => {
      throw new Error("國泰世華信用卡狀態回應不是有效 JSON，未更新資料。");
    }),
  );
  console.log(JSON.stringify({ event: "cathaybk_card_status", cardStatus }));
  // The bank's C0101 frontend treats Invalid as no credit card.
  if (cardStatus === "Invalid") {
    confirmedNoCard();
    return {
      bankAccounts,
      bankBalanceSnapshots,
      bankTransactions,
      creditCardBills,
    };
  }
  let waitTimedOut = false;
  await page
    .waitForFunction(
      () => /卡片末四碼[：:]\s*\d{4}/.test(document.body?.innerText ?? ""),
      { timeout: 15000 },
    )
    .catch((error: unknown) => {
      if (!(error instanceof TimeoutError)) throw error;
      waitTimedOut = true;
    });
  assertCathayNotLoggedOut(page);

  const overviewText = await page.evaluate(() => document.body.innerText);
  const cardOverview = parseCathayCardOverview(overviewText);

  console.log(
    JSON.stringify({
      event: "cathaybk_card_overview_parsed",
      cardDetected: cardOverview.cardDetected,
      paymentDueDateAvailable: Boolean(cardOverview.paymentDueDate),
      noPaymentNeeded: cardOverview.noPaymentNeeded,
      waitTimedOut,
      currentUrl: safeCathayDiagnosticUrl(page.url()),
    }),
  );

  if (!cardOverview.cardDetected) {
    if (
      !isNoCreditCardMessage(overviewText) &&
      !(
        /信用卡(?:帳戶)?總覽/.test(overviewText) &&
        /立即(?:線上)?辦卡/.test(overviewText)
      )
    )
      throw new Error("國泰世華信用卡總覽無法辨識，未更新資料。");
    console.log(
      "[cathaybk] no credit card detected; skipping card account and bills",
    );
    return {
      bankAccounts,
      bankBalanceSnapshots,
      bankTransactions,
      creditCardBills,
    };
  }

  // ponytail: always use main — CathayBK pools limit across all cards
  const sourceId = "credit:cathaybk:main";

  bankAccounts.push({
    sourceId,
    institutionName: "國泰世華銀行",
    accountName: cardOverview.cardName,
    accountType: "credit",
    currency: "TWD",
    creditLimit: cardOverview.creditLimit || undefined,
    raw: cardOverview,
  });

  bankBalanceSnapshots.push({
    accountId: sourceId,
    sourceId: `${sourceId}:${asOfAt}`,
    balance: -cardOverview.unpaidAmount,
    availableBalance: cardOverview.availableCredit || undefined,
    paymentDueDate: cardOverview.paymentDueDate ?? undefined,
    noPaymentNeeded: cardOverview.noPaymentNeeded,
    currency: "TWD",
    asOfAt,
    raw: cardOverview,
  });

  // ── C0102: bill history + transactions via OnlineBankingApi ───────────
  await page.goto(CREDIT_CARD_BILL_URL, {
    waitUntil: "networkidle2",
    timeout: 60000,
  });
  await new Promise((r) => setTimeout(r, 2000));

  const apiResult = (await page.evaluate(async (maxMonths: number) => {
    // Get JWT + customerId
    const jwtData = await new Promise<{ token: string; customerId: string }>(
      (resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/MyBank/Customized/GetJWT");
        xhr.withCredentials = true;
        xhr.onload = () => {
          try {
            const d = JSON.parse(xhr.responseText).Data;
            resolve({ token: d.JwtToken, customerId: d.CustomerId });
          } catch {
            resolve({ token: "", customerId: "" });
          }
        };
        xhr.onerror = () => resolve({ token: "", customerId: "" });
        xhr.send();
      },
    );

    if (!jwtData.token) return null;

    const { token: jwt, customerId } = jwtData;

    // ponytail: functionSeqNo format observed from browser: YYYYMMDDHHmmss + UUID
    const now = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const functionSeqNo = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}${crypto.randomUUID()}`;

    function xhrPost(
      endpoint: string,
      extra: Record<string, unknown> = {},
    ): Promise<unknown> {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open(
          "POST",
          `/OnlineBankingApi/ClientCard/Api/ClientCard/${endpoint}`,
        );
        xhr.withCredentials = true;
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.setRequestHeader("Authorization", `Bearer ${jwt}`);
        xhr.onload = () => {
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            resolve(null);
          }
        };
        xhr.onerror = () => resolve(null);
        xhr.send(
          JSON.stringify({ functionSeqNo, content: { customerId, ...extra } }),
        );
      });
    }

    // 1. Get list of available historical months (bank provides up to 12)
    function successfulContent(value: unknown): Record<string, unknown> | null {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      const envelope = value as Record<string, unknown>;
      return envelope.success === true &&
        envelope.returnCode === "0000" &&
        envelope.content &&
        typeof envelope.content === "object" &&
        !Array.isArray(envelope.content)
        ? (envelope.content as Record<string, unknown>)
        : null;
    }
    function safeSummary(value: unknown) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return null;
      }
      const summary = value as Record<string, unknown>;
      return {
        unPaidAmount:
          typeof summary.unPaidAmount === "number" &&
          Number.isFinite(summary.unPaidAmount)
            ? summary.unPaidAmount
            : null,
        paidAmount:
          typeof summary.paidAmount === "number" &&
          Number.isFinite(summary.paidAmount)
            ? summary.paidAmount
            : null,
        currency:
          typeof summary.currency === "string" ? summary.currency : null,
        // 自動扣繳帳號只在頁面內取末四碼，完整帳號不離開瀏覽器。
        autoDebitStatus:
          typeof summary.autoDebitStatus === "string"
            ? summary.autoDebitStatus
            : null,
        autoDebitBankId:
          typeof summary.bankId === "string" && /^\d{3}$/.test(summary.bankId)
            ? summary.bankId
            : null,
        autoDebitAccountLast4:
          typeof summary.account === "string" &&
          /^\d{4,}$/.test(summary.account.trim())
            ? summary.account.trim().slice(-4)
            : null,
      };
    }
    const recentBillResponse = successfulContent(
      await xhrPost("C_BILL_Q_RecentBillInfo"),
    );
    const recentBillInfo = recentBillResponse
      ? {
          recentBillDate:
            typeof recentBillResponse.recentBillDate === "string"
              ? recentBillResponse.recentBillDate
              : null,
          twBillInfo: safeSummary(recentBillResponse.twBillInfo),
          foreignBillInfo: safeSummary(recentBillResponse.foreignBillInfo),
        }
      : null;
    const billInfoResponse = successfulContent(
      await xhrPost("C_BILL_Q_BillInfo"),
    );
    const currencyBillInfoList = Array.isArray(
      billInfoResponse?.currencyBillInfoList,
    )
      ? billInfoResponse.currencyBillInfoList.flatMap((value) => {
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            return [];
          }
          const row = value as Record<string, unknown>;
          return [
            {
              currency: typeof row.currency === "string" ? row.currency : null,
              currencyDataType:
                typeof row.currencyDataType === "string"
                  ? row.currencyDataType
                  : null,
              currentMinPaymentAmount:
                typeof row.currentMinPaymentAmount === "number" &&
                Number.isFinite(row.currentMinPaymentAmount)
                  ? row.currentMinPaymentAmount
                  : null,
            },
          ];
        })
      : [];
    const billInfo = { currencyBillInfoList };

    const historyResp = (await xhrPost("C_BILL_Q_HistoryBillList")) as {
      content?: { historyBillInfoList?: unknown[] };
    } | null;
    const allBills = (historyResp?.content?.historyBillInfoList ??
      []) as Array<{
      billDate: string;
      twdAmount: number | null;
      usdAmount: number | null;
      billStatus: string;
    }>;

    const targetBills = allBills.slice(0, maxMonths);

    // 2. Get transaction details for each month
    const monthDetails: Array<{
      billDate: string;
      twdAmount: number | null;
      sections: unknown[];
    }> = [];
    for (const bill of targetBills) {
      const detail = (await xhrPost("C_BILL_Q_RecentBillDetail", {
        billDate: bill.billDate,
      })) as {
        content?: { twdBillDetailInfo?: unknown[] };
      } | null;
      monthDetails.push({
        billDate: bill.billDate,
        twdAmount: bill.twdAmount,
        sections: detail?.content?.twdBillDetailInfo ?? [],
      });
    }

    return { recentBillInfo, billInfo, allBills: targetBills, monthDetails };
  }, BANK_SYNC_MONTHS)) as {
    recentBillInfo: unknown;
    billInfo: unknown;
    allBills: HistoryBillItem[];
    monthDetails: MonthDetail[];
  } | null;

  if (!apiResult) {
    failedItem("credit", "帳單查詢失敗");
    console.log("[cathaybk] credit card API failed — no bill data");
    return {
      bankAccounts,
      bankBalanceSnapshots,
      bankTransactions,
      creditCardBills,
    };
  }

  console.log(
    `[cathaybk] fetched ${apiResult.allBills.length} historical bills`,
  );

  const recentBillDate = asCathayRecord(
    apiResult.recentBillInfo,
  )?.recentBillDate;
  const historyBills = parseCathayHistoryBills(
    apiResult.allBills,
    sourceId,
    typeof recentBillDate === "string" ? recentBillDate : null,
  );
  const currentBills = parseCathayCurrentBills(
    apiResult.recentBillInfo,
    apiResult.billInfo,
    latestBillContent,
    sourceId,
  );
  const mainAutopay = currentBills.autopayAccounts.get(sourceId);
  if (mainAutopay !== undefined) {
    const mainAccount = bankAccounts.find(
      (account) => account.sourceId === sourceId,
    );
    if (mainAccount) mainAccount.autopayAccount = mainAutopay;
  }
  bankAccounts.push(...currentBills.bankAccounts);
  creditCardBills.push(
    ...mergeCathayCurrentBills(historyBills, currentBills.creditCardBills),
  );

  console.log(`[cathaybk] credit card bills: ${creditCardBills.length}`);

  // Build bankTransactions from bill details (skip carry-forward summary rows)
  const seen = new Map<string, number>();
  for (const month of apiResult.monthDetails) {
    for (const section of month.sections as BillDetailSection[]) {
      if (section.detailType === "LastBillAmount") continue;
      for (const trade of section.tradeData ?? []) {
        if (!trade.amount) continue;
        const date = normalizeDateStr(trade.consumeDate ?? month.billDate);
        const authorizedAt = normalizeCathayAuthorizedAt(
          trade.consumeDate ?? month.billDate,
        );
        const desc = trade.transDesc || "國泰信用卡消費";
        const key = [date, sourceId, trade.amount, desc].join(":");
        const occ = (seen.get(key) ?? 0) + 1;
        seen.set(key, occ);
        bankTransactions.push({
          accountId: sourceId,
          sourceId: `${key}:${occ}`,
          postedDate: date,
          authorizedAt,
          amount: trade.amount < 0 ? trade.amount : -trade.amount,
          currency: "TWD",
          description: desc,
          raw: {
            ...trade,
            billDate: month.billDate,
            detailType: section.detailType,
            duplicateOccurrence: occ,
          },
        });
      }
    }
  }

  console.log(
    `[cathaybk] credit card transactions: ${bankTransactions.length}`,
  );

  return {
    bankAccounts,
    bankBalanceSnapshots,
    bankTransactions,
    creditCardBills,
  };
}

export async function scrapeLoans(page: Page): Promise<LoanScraped> {
  // 主要方式：在已登入的 OnlineBanking 頁面內呼叫 L_ACCT_Q_OverView，不開啟
  // 貸款總覽頁；API 失敗時才改走總覽頁 DOM 解析，避免同步退化。
  const api = await readCathayLoanOverviewFromApi(page);
  let loanOverview: { loanRecords: CathayLoanRecord[]; complete: boolean };
  if (api.parsed?.ok) {
    loanOverview = api.parsed;
    logCathayLoanOverview({
      method: "api",
      count: loanOverview.loanRecords.length,
      complete: loanOverview.complete,
      returnCode: api.returnCode,
      status: api.status,
      fallbackReason: null,
      sessionResult: api.sessionResult,
    });
  } else {
    const fallbackReason =
      api.parsed && !api.parsed.ok ? api.parsed.reason : api.failure;
    let count: number | null = null;
    let complete: boolean | null = null;
    try {
      loanOverview = await readCathayLoanOverviewFromPage(page);
      count = loanOverview.loanRecords.length;
      complete = loanOverview.complete;
    } finally {
      logCathayLoanOverview({
        method: "page",
        count,
        complete,
        returnCode: api.returnCode,
        status: api.status,
        fallbackReason: fallbackReason ?? "unknown",
        sessionResult: api.sessionResult,
      });
    }
  }

  const { bankAccounts, bankBalanceSnapshots } = mapCathayLoanRecords(
    loanOverview.loanRecords,
  );

  // 同一個 session（GetJWT + UserProfile idType）沿用到扣款帳戶 API；取不到
  // session 時由扣款帳戶流程在貸款總覽頁上自行再取一次。
  await attachCathayLoanAutopayAccounts(
    page,
    bankAccounts,
    api.sessionResult?.session ? api.sessionResult : undefined,
  );

  return {
    bankAccounts,
    bankBalanceSnapshots,
    bankTransactions: [],
    creditCardBills: [],
    loanOverviewComplete: loanOverview.complete,
  };
}

type CathayLoanOverviewApiAttempt = {
  sessionResult: CathayApiSessionResult | undefined;
  parsed: CathayLoanOverviewApiParseResult | undefined;
  /** 未取得 API 回應前就失敗的原因。 */
  failure:
    "no_page_context" | "logout" | "no_session" | "evaluate_failed" | null;
  returnCode: string;
  status: string | null;
};

function isCathayOnlineBankingUrl(url: string) {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "www.cathaybk.com.tw" &&
      parsed.pathname.startsWith("/OnlineBanking/") &&
      !/\/logout\//i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * 取得 API session 並呼叫 `L_ACCT_Q_OverView`。目前頁面已在 OnlineBanking 時
 * 直接使用（同源 XHR）；否則以 `domcontentloaded` 開啟存款總覽作為輕量頁面，
 * 不開啟貸款總覽頁。永不拋錯；失敗時由呼叫端改走 DOM。
 */
async function readCathayLoanOverviewFromApi(
  page: Page,
): Promise<CathayLoanOverviewApiAttempt> {
  const attempt: CathayLoanOverviewApiAttempt = {
    sessionResult: undefined,
    parsed: undefined,
    failure: null,
    returnCode: "not_called",
    status: null,
  };
  if (!isCathayOnlineBankingUrl(page.url())) {
    try {
      await page.goto(DEPOSIT_OVERVIEW_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
    } catch {
      attempt.failure = "no_page_context";
      return attempt;
    }
    if (/\/logout\//i.test(page.url())) {
      attempt.failure = "logout";
      return attempt;
    }
    if (!isCathayOnlineBankingUrl(page.url())) {
      attempt.failure = "no_page_context";
      return attempt;
    }
  }

  attempt.sessionResult = await getCathayApiSessionSafely(page);
  const session = attempt.sessionResult?.session ?? null;
  if (!session) {
    attempt.failure = "no_session";
    return attempt;
  }
  let response: CathayLoanOverviewApiResponse | undefined;
  try {
    response = await page.evaluate(queryCathayLoanOverviewApi, { session });
  } catch {
    attempt.failure = "evaluate_failed";
    return attempt;
  }
  if (!response || typeof response !== "object") {
    attempt.failure = "evaluate_failed";
    return attempt;
  }
  attempt.returnCode =
    typeof response.returnCode === "string" &&
    /^[A-Za-z0-9_]{1,12}$/.test(response.returnCode)
      ? response.returnCode
      : "invalid";
  attempt.status =
    typeof response.status === "string" &&
    /^[A-Za-z_]{1,20}$/.test(response.status)
      ? response.status
      : null;
  try {
    attempt.parsed = parseCathayLoanOverviewApi(response);
  } catch {
    attempt.parsed = { ok: false, reason: "schema_mismatch" };
  }
  return attempt;
}

/** 記錄貸款總覽來源；不含帳號、金額、token、customerId 或 idType。 */
function logCathayLoanOverview(fields: {
  method: "api" | "page";
  count: number | null;
  complete: boolean | null;
  returnCode: string;
  status: string | null;
  fallbackReason: string | null;
  sessionResult: CathayApiSessionResult | undefined;
}) {
  console.log(
    JSON.stringify({
      event: "cathaybk_loan_overview",
      method: fields.method,
      count: fields.count,
      complete: fields.complete,
      returnCode: fields.returnCode,
      status: fields.status,
      fallbackReason: fields.fallbackReason,
      apiJwtAvailable: fields.sessionResult?.diagnostics.jwtAvailable === true,
      userProfileReturnCode: cathayUserProfileReturnCode(fields.sessionResult),
    }),
  );
}

/** 後備方式：開啟貸款總覽頁並解析 DOM。 */
async function readCathayLoanOverviewFromPage(
  page: Page,
): Promise<{ loanRecords: CathayLoanRecord[]; complete: boolean }> {
  logCathayLoanStage("navigation", "started", {
    navigationCompleted: false,
    logoutDetected: false,
  });
  try {
    await page.goto(LOAN_OVERVIEW_URL, {
      waitUntil: "networkidle2",
      timeout: 60_000,
    });
  } catch (error) {
    logCathayLoanStage("navigation", "failed", {
      navigationCompleted: false,
      logoutDetected: false,
    });
    throw error;
  }

  const logoutDetected = page.url().includes("/logout/");
  logCathayLoanStage("navigation", logoutDetected ? "failed" : "complete", {
    navigationCompleted: true,
    logoutDetected,
  });
  if (logoutDetected) {
    throw new Error("Cathay Bank forced logout on loan overview page.");
  }

  let overviewQueryWaitSatisfied = false;
  logCathayLoanStage("query_wait", "started", {});
  try {
    await page.waitForFunction(isCathayLoanOverviewQuerySettled, {
      timeout: 15_000,
    });
    overviewQueryWaitSatisfied = true;
    logCathayLoanStage("query_wait", "complete", {
      waitResolved: true,
      timeoutReached: false,
    });
  } catch (error) {
    if (error instanceof TimeoutError) {
      logCathayLoanStage("query_wait", "timeout", {
        waitResolved: false,
        timeoutReached: true,
      });
    } else {
      logCathayLoanStage("query_wait", "failed", {
        waitResolved: false,
        timeoutReached: false,
      });
      throw error;
    }
  }

  logCathayLoanStage("dom_extraction", "started", {});
  let extraction: Awaited<ReturnType<typeof extractCathayLoanOverviewDom>>;
  try {
    extraction = await page.evaluate(extractCathayLoanOverviewDom);
  } catch (error) {
    logCathayLoanStage("dom_extraction", "failed", {
      extractionReturned: false,
    });
    throw error;
  }
  logCathayLoanStage("dom_extraction", "complete", {
    extractionReturned: true,
    overviewRecognized: extraction.overviewRecognized,
    extractedCardCount: extraction.loanAccounts.length,
  });
  logCathayLoanDomDiagnostics(extraction, overviewQueryWaitSatisfied);
  logCathayLoanStage("parse", "started", {
    detectedCardCount: extraction.loanAccounts.length,
  });
  let loanOverview: ReturnType<typeof parseCathayLoanOverviewForSync>;
  try {
    loanOverview = parseCathayLoanOverviewForSync(extraction);
  } catch (error) {
    logCathayLoanStage("parse", "failed", {
      detectedCardCount: extraction.loanAccounts.length,
    });
    throw error;
  }
  const loanRecords = loanOverview.loanRecords;
  logCathayLoanStage(
    "parse",
    loanOverview.complete ? "complete" : "incomplete",
    {
      detectedCardCount: extraction.loanAccounts.length,
      parsedCardCount: loanRecords.length,
      overviewComplete: loanOverview.complete,
    },
  );
  return loanOverview;
}

/** API 與 DOM 兩種來源共用的帳戶／餘額快照對應，確保兩者輸出完全相同。 */
function mapCathayLoanRecords(loanRecords: CathayLoanRecord[]) {
  const asOfAt = new Date().toISOString();
  const bankAccounts: Scraped["bankAccounts"] = [];
  const bankBalanceSnapshots: Scraped["bankBalanceSnapshots"] = [];

  logCathayLoanStage("record_mapping", "started", {
    parsedAccountCount: loanRecords.length,
  });
  try {
    for (const loan of loanRecords) {
      const sourceId = `loan:cathaybk:${loan.accountNumber}`;
      const sanitized = {
        ...(loan.loanCategory ? { category: loan.loanCategory } : {}),
        accountLast4: loan.accountNumber.slice(-4),
        ...(loan.interestRate !== undefined
          ? { interestRate: loan.interestRate }
          : {}),
        currentPaymentAmount: loan.currentPaymentAmount,
        paymentDueDate: loan.paymentDueDate,
        paymentStatus: loan.paymentStatus,
        balance: loan.balance,
        ...(loan.installmentsPaid !== undefined &&
        loan.installmentsTotal !== undefined
          ? {
              installmentsPaid: loan.installmentsPaid,
              installmentsTotal: loan.installmentsTotal,
            }
          : {}),
        currency: loan.currency,
      };

      bankAccounts.push({
        sourceId,
        institutionName: "國泰世華銀行",
        accountName: loanAccountName(loan.loanCategory, loan.accountNumber),
        accountType: "loan",
        ...(loan.loanCategory ? { loanCategory: loan.loanCategory } : {}),
        ...(loan.interestRate !== undefined
          ? { loanInterestRate: loan.interestRate }
          : {}),
        currency: loan.currency,
        raw: sanitized,
      });
      bankBalanceSnapshots.push({
        accountId: sourceId,
        sourceId: `${sourceId}:${asOfAt}`,
        balance: -loan.balance,
        currency: loan.currency,
        ...(loan.paymentDueDate ? { paymentDueDate: loan.paymentDueDate } : {}),
        loanPaymentAmount: loan.currentPaymentAmount,
        ...(loan.paymentStatus
          ? { loanPaymentStatus: loan.paymentStatus }
          : {}),
        ...(loan.installmentsPaid !== undefined &&
        loan.installmentsTotal !== undefined
          ? {
              loanInstallmentsPaid: loan.installmentsPaid,
              loanInstallmentsTotal: loan.installmentsTotal,
            }
          : {}),
        asOfAt,
        raw: sanitized,
      });
    }
  } catch (error) {
    logCathayLoanStage("record_mapping", "failed", {
      parsedAccountCount: loanRecords.length,
      mappedAccountCount: bankAccounts.length,
      mappedSnapshotCount: bankBalanceSnapshots.length,
    });
    throw error;
  }
  logCathayLoanStage("record_mapping", "complete", {
    parsedAccountCount: loanRecords.length,
    mappedAccountCount: bankAccounts.length,
    mappedSnapshotCount: bankBalanceSnapshots.length,
  });

  return { bankAccounts, bankBalanceSnapshots };
}

class CathayForcedLogoutError extends Error {
  constructor() {
    super("Cathay Bank forced logout on loan detail page.");
    this.name = "CathayForcedLogoutError";
  }
}

/**
 * 讀取各筆貸款的扣款帳戶。明細只是補充資訊：單筆讀取失敗時不寫
 * `autopayAccount`（保留舊資料），不影響貸款同步本身。
 *
 * 主要方式在目前的 OnlineBanking 頁面內直接呼叫 `L_ACCT_Q_OverViewDetail`，
 * 不載入頁面以節省 Worker CPU；只有 API 對所有貸款都無法取得可用回應時，
 * 才改為逐筆開啟明細頁。部分失敗的貸款維持 undefined，不再開頁補查。
 */
async function attachCathayLoanAutopayAccounts(
  page: Page,
  loanAccounts: Scraped["bankAccounts"],
  existingSession?: CathayApiSessionResult,
) {
  if (loanAccounts.length === 0) return;
  const loanAccountNumbers = loanAccounts.map((account) =>
    account.sourceId.replace(/^loan:cathaybk:/, ""),
  );

  const sessionResult =
    existingSession ?? (await getCathayApiSessionSafely(page));
  // session 只在兩次 page.evaluate 之間傳遞，不可寫入 log。
  const session = sessionResult?.session ?? null;
  const sessionLog = {
    apiJwtAvailable: sessionResult?.diagnostics.jwtAvailable === true,
    userProfileReturnCode: cathayUserProfileReturnCode(sessionResult),
  };
  let api: CathayLoanAutopayApiResult | undefined;
  if (session) {
    try {
      api = await page.evaluate(queryCathayLoanAutopayApi, {
        accounts: loanAccountNumbers,
        session,
      });
    } catch {
      api = undefined;
    }
  }
  const apiLoans = Array.isArray(api?.loans) ? api.loans : [];
  const apiUsableCount = apiLoans.filter((loan) => loan.usable).length;

  if (apiUsableCount > 0) {
    let found = 0;
    let unset = 0;
    let unknown = 0;
    for (const [index, account] of loanAccounts.entries()) {
      const loan = apiLoans.find((item) => item.index === index);
      const hint = loan?.autopayAccount;
      let result: "found" | "unset" | "unknown" = "unknown";
      if (
        loan?.result === "found" &&
        hint &&
        /^\d{3}$/.test(hint.bankCode) &&
        /^\d{4}$/.test(hint.last4)
      ) {
        account.autopayAccount = { bankCode: hint.bankCode, last4: hint.last4 };
        result = "found";
        found++;
      } else if (loan?.result === "unset" && hint === null) {
        account.autopayAccount = null;
        result = "unset";
        unset++;
      } else {
        unknown++;
      }
      // 每筆只記結構，不記帳號、金額或回應值。
      console.log(
        JSON.stringify({
          event: "cathaybk_loan_autopay_detail",
          index,
          category: account.loanCategory ?? null,
          result,
          source: "api",
          returnCode: loan?.returnCode ?? "missing",
          elapsedMs: loan?.elapsedMs ?? 0,
          attempts: loan?.attempts ?? 0,
        }),
      );
    }
    console.log(
      JSON.stringify({
        event: "cathaybk_loan_autopay",
        method: "api",
        loanCount: loanAccounts.length,
        found,
        unset,
        unknown,
        apiUsableCount,
        idTypeSent: api?.idTypeSent === true,
        ...sessionLog,
      }),
    );
    return;
  }

  await attachCathayLoanAutopayAccountsFromDetailPages(
    page,
    loanAccounts,
    loanAccountNumbers,
    { idTypeSent: api?.idTypeSent === true, ...sessionLog },
  );
}

/** 取得頁面內 API session；失敗時回傳 undefined，不拋錯。 */
async function getCathayApiSessionSafely(
  page: Page,
): Promise<CathayApiSessionResult | undefined> {
  try {
    const result = await page.evaluate(getCathayApiSession);
    return result && typeof result === "object" ? result : undefined;
  } catch {
    return undefined;
  }
}

/** UserProfile 的 returnCode，僅供 log；不含 token、customerId 或 idType 值。 */
function cathayUserProfileReturnCode(
  result: CathayApiSessionResult | undefined,
): string {
  const code = result?.diagnostics.userProfileReturnCode;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,12}$/.test(code)
    ? code
    : "missing";
}

/** 後備方式：逐筆開啟貸款明細頁，依標籤讀取扣款行庫與扣款帳號。 */
async function attachCathayLoanAutopayAccountsFromDetailPages(
  page: Page,
  loanAccounts: Scraped["bankAccounts"],
  loanAccountNumbers: string[],
  apiDiagnostics: {
    apiJwtAvailable: boolean;
    idTypeSent: boolean;
    userProfileReturnCode: string;
  },
) {
  let found = 0;
  let unset = 0;
  let unknown = 0;
  // 明細頁每次都是完整頁面載入；在瀏覽器端擋掉圖片、字型與第三方追蹤，
  // 減少 CDP 事件，避免整體同步超過 Worker CPU 上限。
  const blocker = await blockCathayLoanDetailAssets(page);
  try {
    for (const [index, account] of loanAccounts.entries()) {
      const loanAccountNumber = loanAccountNumbers[index];
      // 每筆只記結構與布林，不記帳號、金額或頁面文字值。
      const log: Record<string, unknown> = {
        event: "cathaybk_loan_autopay_detail",
        index,
        category: account.loanCategory ?? null,
        source: "page",
      };
      const startedAt = Date.now();
      try {
        await page.goto(
          `${CATHAY_LOAN_DETAIL_URL}?account=${encodeURIComponent(loanAccountNumber)}`,
          { waitUntil: "domcontentloaded", timeout: 30_000 },
        );
        const finalUrl = page.url();
        if (finalUrl.includes("/logout/")) {
          throw new CathayForcedLogoutError();
        }
        log.waitResolved = await page
          .waitForFunction(
            () => {
              const text = document.body?.textContent ?? "";
              return (
                /扣款行庫/.test(text) &&
                /扣款帳號/.test(text) &&
                /[(（]\d{3}[)）]/.test(text)
              );
            },
            { timeout: 10_000 },
          )
          .then(() => true)
          .catch((error: unknown) => {
            if (!(error instanceof TimeoutError)) throw error;
            return false;
          });
        const extraction = await page.evaluate(extractCathayLoanDetailDom);
        log.fieldSource = extraction.fieldSource;
        const autopayAccount = parseCathayLoanAutopayAccount(
          extraction,
          loanAccountNumber,
        );
        if (autopayAccount === undefined) {
          log.result = "unknown";
          unknown++;
          continue;
        }
        account.autopayAccount = autopayAccount;
        log.result = autopayAccount === null ? "unset" : "found";
        if (autopayAccount === null) unset++;
        else found++;
      } catch (error) {
        log.result = "error";
        log.errorName = error instanceof Error ? error.name : typeof error;
        unknown++;
        if (error instanceof CathayForcedLogoutError) throw error;
      } finally {
        log.elapsedMs = Date.now() - startedAt;
        console.log(JSON.stringify(log));
      }
    }
  } finally {
    await blocker?.release();
  }
  console.log(
    JSON.stringify({
      event: "cathaybk_loan_autopay",
      method: "page",
      loanCount: loanAccounts.length,
      found,
      unset,
      unknown,
      assetBlocking: blocker !== undefined,
      ...apiDiagnostics,
    }),
  );
}

const CATHAY_LOAN_DETAIL_BLOCKED_URLS = [
  "*.png*",
  "*.jpg*",
  "*.jpeg*",
  "*.gif*",
  "*.svg*",
  "*.webp*",
  "*.ico*",
  "*.woff*",
  "*.ttf*",
  "*.mp4*",
  "*licdn.com*",
  "*flvcdn.net*",
  "*facebook.*",
  "*doubleclick.net*",
  "*google-analytics.com*",
  "*googletagmanager.com*",
  "*amazonaws.com*",
  "*demdex.net*",
  "*omtrdc.net*",
  "*cathay-cube.com.tw*",
];

async function blockCathayLoanDetailAssets(
  page: Page,
): Promise<{ release: () => Promise<void> } | undefined> {
  if (typeof page.createCDPSession !== "function") return undefined;
  try {
    const cdp = await page.createCDPSession();
    await cdp.send("Network.enable");
    await cdp.send("Network.setBlockedURLs", {
      urls: CATHAY_LOAN_DETAIL_BLOCKED_URLS,
    });
    return {
      release: async () => {
        await cdp
          .send("Network.setBlockedURLs", { urls: [] })
          .catch(() => undefined);
        await cdp.detach().catch(() => undefined);
      },
    };
  } catch {
    return undefined;
  }
}

// ---- Utilities ----

function normalizeDateStr(value: unknown): string {
  if (typeof value !== "string") return new Date().toISOString();
  const s = value.trim().replace(/\//g, "-");
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.000Z`;
  return s || new Date().toISOString();
}

/**
 * Normalizes a Cathay transaction timestamp for authorizedAt without
 * inventing midnight for date-only rows.  Timestamps without an explicit
 * offset are bank-local Taiwan time; timestamps with an offset keep that
 * offset in canonical ISO form.  Invalid source values return undefined.
 */
export function normalizeCathayAuthorizedAt(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const source = value.trim().replace(/\//g, "-");
  if (!source) return undefined;

  const match = source.match(
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/,
  );
  if (!match) return undefined;

  const [, date, hour, minute, second, fraction, zone] = match;
  if (!isValidCathayDate(date)) return undefined;
  if (!hour) return date;

  const hours = Number(hour);
  const minutes = Number(minute);
  const seconds = Number(second ?? "0");
  if (hours > 23 || minutes > 59 || seconds > 59) return undefined;

  const normalizedZone = normalizeCathayOffset(zone);
  if (!normalizedZone) return undefined;
  const normalizedFraction = fraction
    ? `.${fraction.slice(0, 3).padEnd(3, "0")}`
    : "";
  return `${date}T${hour}:${minute}:${String(seconds).padStart(2, "0")}${normalizedFraction}${normalizedZone}`;
}

function normalizeCathayOffset(value: string | undefined): string | undefined {
  if (!value) return "+08:00";
  if (value === "Z") return value;
  const match = value.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) return undefined;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 23 || minutes > 59) return undefined;
  return `${match[1]}${match[2]}:${match[3]}`;
}

function isValidCathayDate(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}
