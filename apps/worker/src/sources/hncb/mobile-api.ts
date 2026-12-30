import forge from "node-forge";

import { bankHttpFailure, bankServiceReason } from "../bank-error";
import {
  CaptchaUnreadableError,
  runAutoCaptchaAttempts,
} from "../captcha-retry";
import { reportSyncProgress } from "../sync-progress";
import { BANK_SYNC_MONTHS } from "../sync-window";
import type { SyncResult } from "../types";
import {
  HncbCaptchaRejectedError,
  HncbConnectionError,
  HncbCredentialRejectedError,
  HncbSessionExpiredError,
  HncbVerificationRequiredError,
} from "./errors";

export {
  HncbCaptchaRejectedError,
  HncbConnectionError,
  HncbCredentialRejectedError,
  HncbSessionExpiredError,
  HncbVerificationRequiredError,
} from "./errors";

/**
 * 華南銀行+ App（tw.com.hncb.nmbank 1.70.0）Ixtein API client。
 * 協定來源：公開 APK assets/www 靜態逆向、唯讀握手實測（oauth +
 * main/init），以及真實帳號同步驗證的登入後資料端點欄位格式。
 */
const HNCB_SERVER_URL = "https://mobile2.hncb.com.tw/imp-web/ixtein";
const HNCB_CLIENT_ID = "ebank";
// 公開 APK 1.70.0 assets/www/settings.json 的 token（client_secret），
// 與所有安裝實例共用，不是使用者憑證。
const HNCB_CLIENT_SECRET = "3965fabfe5b44959b08f89ff34f4ff44";
// settings.json detailVersion，登入 rqData.appVersion 使用此值。
const HNCB_DETAIL_VERSION = "0202643600";
// 信封 appVersion 為原生 androidVersion（JS 層不可見），推定與 App 版本相同。
const HNCB_APP_VERSION = "1.70.0";
const HNCB_DEVICE_MANUFACTURER = "samsung";
const HNCB_DEVICE_MODEL = "SM-S9110";
const HNCB_DEVICE_PLATFORM = "Android";
const HNCB_DEVICE_VERSION = "14";
const REQUEST_TIMEOUT_MS = 45_000;
const PENDING_SESSION_TTL_MS = 120_000;

// home 未下發 icipherToken 時 App 內建的 fallback（loginType=1 存款戶）。
const FALLBACK_ICIPHER: HncbCipherToken = {
  exponent: "03",
  modulus:
    "BBE5EAD6223753536B781BD32432B98684A39088D92B2F7D40A253B6F7B82EAB3FCC102BC29CA11847EF40E82836291B7051C47E1852C943E8E06043454A4F959DAA0421A7237C197DFB28B1C31133C178CDA92EA3C4BD05FDAA1F5F48C17C8160013DCC3B851F8C3B393FA7D75FFC327F399FA86EC0441029570305FC2FE2F1",
};

const HOME_PATH = "/mhm/mhmot001/home";
const HOME_LOGIN_PATH = "/mhm/mhmot001/homelogin";
const LOGIN_PATH = "/mhm/mhmot001/login";
const AGREEMENT_LOGIN_PATH = "/mhm/mhmot001/agreementlogin";
const DOUBLE_LOGIN_PATH = "/mhm/mhmot001/doublelogin";
const LOGIN_HOME_PATH = "/mhm/mhmqu001/home";
// App doLogout 以 sendAndReceiveAsync 呼叫此路徑（空 rqData），
// 成功與失敗都清本地登入狀態。
const LOGOUT_PATH = "/mhm/mhmot002/home";
const ONBOARDING_HOME_PATH = "/mhm/mhmot004/home";
const ONBOARDING_NEXT_TIME_PATH = "/mhm/mhmot004/nexttime";
const DEPOSIT_OVERVIEW_PATH = "/mtx/mtxqu001/home";
const FOREIGN_DEPOSIT_OVERVIEW_PATH = "/mfx/mfxqu001/home";
const CREDIT_CARD_OVERVIEW_PATH = "/mcc/mccqu001/home";
const CREDIT_CARD_UNBILLED_PATH = "/mcc/mccqu004/querybill";
const CREDIT_CARD_BILL_PATH = "/mcc/mccqu003/querybill";
const LOAN_OVERVIEW_PATH = "/mln/mlnqu002/home";

/** 信封 code 屬 session 失效（重複登入／逾時），需重新登入而非略過。 */
const SESSION_EXPIRED_CODES = new Set([
  "CSS0008",
  "SYS0006",
  "SYS0023",
  "SYS0018",
]);

type JsonRecord = Record<string, unknown>;

export type HncbFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * App API 版 config（本地型別，整合時與 protocol.ts 的 hncbConfigSchema 對齊）。
 * deviceCode／randomNumber 為持久化虛擬裝置身分，應由 sync 層在首次同步前
 * 產生並寫入 encrypted_config；未提供時 client 會臨時產生（不持久化）。
 */
export interface HncbApiConfig {
  userId?: string;
  account?: string;
  password?: string;
  deviceCode?: string;
  randomNumber?: string;
  pendingSession?: string;
  pendingSessionExpiresAt?: string;
  captcha?: string;
}

export interface HncbCipherToken {
  modulus: string;
  exponent: string;
}

export interface HncbApiCaptchaChallenge {
  captchaImage: string;
  contentType: string;
  imageBytes: ArrayBuffer;
  /** server 下發的驗證碼明文（captchaOrgString，4 碼時才有），可免 OCR。 */
  captchaText?: string;
  pendingSession: string;
  pendingSessionExpiresAt: string;
}

/** 登入後各端點的原始 rsData，交由 protocol.ts 解析正規化。 */
export interface HncbApiPayloads {
  /** /mhm/mhmqu001/home 登入後首頁。 */
  home?: JsonRecord;
  /** /mtx/mtxqu001/home 臺幣存款總覽（accountDataList 等）。 */
  depositOverview?: JsonRecord;
  /** /mfx/mfxqu001/home 外幣存款總覽（accountDatas 等）；抓取失敗時缺席。 */
  foreignDepositOverview?: JsonRecord;
  /** /mcc/mccqu001/home 信用卡總覽（creditCards、paymentAmount 等）。 */
  creditCardOverview?: JsonRecord;
  /** /mcc/mccqu004/querybill 未出帳（pendingbillData）。 */
  creditCardUnbilled?: JsonRecord;
  /** /mcc/mccqu003/querybill 近 BANK_SYNC_MONTHS 期帳單（billData），新到舊。 */
  creditCardBills?: JsonRecord[];
  /** /mln/mlnqu002/home 貸款總覽（detailList 等）；抓取失敗時缺席。 */
  loans?: JsonRecord;
}

export interface HncbApiSyncOptions {
  /** 帳單月份的基準時間（預設現在），供測試注入。 */
  now?: Date;
  /** 整次同步取消訊號；取消後不再啟動登入或資料請求。 */
  signal?: AbortSignal;
}

type HncbCredentials = Required<
  Pick<HncbApiConfig, "userId" | "account" | "password">
>;

type HncbSessionState = {
  version: 1;
  accessToken: string;
  fixNumberS: string;
  enableChecksum: boolean;
  enableEncrypt: boolean;
  deviceCode: string;
  randomNumber: string;
  sessionPk: string;
  txnToken: string;
  txnIxd: string;
  cipher: HncbCipherToken;
};

export function requireHncbApiCredentials(
  config: Pick<HncbApiConfig, "userId" | "account" | "password">,
): HncbCredentials {
  if (
    !isNonEmptyString(config.userId) ||
    !isNonEmptyString(config.account) ||
    !isNonEmptyString(config.password)
  ) {
    throw new HncbVerificationRequiredError(
      "請填寫身分證字號、使用者代號與網銀密碼。",
    );
  }
  return {
    userId: config.userId.trim().toUpperCase(),
    account: config.account,
    password: config.password,
  };
}

export function classifyHncbApiError(error: unknown) {
  if (
    error instanceof HncbVerificationRequiredError ||
    error instanceof HncbConnectionError
  ) {
    return error;
  }
  return new HncbConnectionError("華南銀行資料同步暫時無法完成。");
}

/**
 * 握手（oauth → main/init）後依序呼叫 home（取 E2E cipher）與
 * homelogin（取圖形驗證碼），序列化 session 供人工輸入接續登入。
 */
export interface HncbApiPrepareOptions {
  /** 工作階段失效重試的退避等待（wall-clock sleep，不耗 CPU）；供測試注入。 */
  sleep?: (ms: number) => Promise<void>;
  /** 整次同步取消訊號。 */
  signal?: AbortSignal;
}

/** 登入前 SYS0042 最多握手次數（含首次）；登入尚未送出，不扣登入額度。 */
const PREPARE_MAX_ATTEMPTS = 3;
const PREPARE_BACKOFF_MS = [1_000, 2_000] as const;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function prepareHncbApiCaptcha(
  config: HncbApiConfig,
  fetcher: HncbFetch = globalThis.fetch.bind(globalThis),
  options: HncbApiPrepareOptions = {},
): Promise<HncbApiCaptchaChallenge> {
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      options.signal?.throwIfAborted();
      return await prepareHncbApiCaptchaOnce(config, fetcher, options.signal);
    } catch (error) {
      // SYS0042 為登入前 session 逾時（App 顯示 before-login.session.timeout
      // 後 reloadApp 重來，實測 homelogin 步驟會回此碼且可能連續發生）。
      // 此時登入尚未送出，退避後重新握手是安全的；最多握手
      // 三次，仍失敗就照常回報，不送登入、不扣登入額度。
      if (
        !(error instanceof HncbAdapterRejectedError) ||
        error.code !== "SYS0042" ||
        attempt >= PREPARE_MAX_ATTEMPTS
      ) {
        throw error;
      }
      logHncbApiEvent("pre_login_session_timeout_retry", {
        stage: "mhmot001",
        code: "SYS0042",
        attempt: String(attempt),
      });
      await sleep(PREPARE_BACKOFF_MS[attempt - 1]);
    }
  }
}

async function prepareHncbApiCaptchaOnce(
  config: HncbApiConfig,
  fetcher: HncbFetch,
  signal?: AbortSignal,
): Promise<HncbApiCaptchaChallenge> {
  const session = new HncbIxteinSession(fetcher, config, signal);
  try {
    await session.bootstrap();
    const home = await session.callRsData(HOME_PATH, {});
    session.captureCipher(home);
    if (numberValue(home.blackList) > 0) {
      throw new HncbVerificationRequiredError(
        "華南銀行已封鎖此虛擬裝置登入，請先使用官方 App 確認帳號狀態。",
      );
    }
    const homeLogin = await session.callRsData(HOME_LOGIN_PATH, {});
    const captcha = parseCaptchaImage(homeLogin.captchaImgString);
    const orgString = stringValue(homeLogin.captchaOrgString);
    return {
      captchaImage: `data:${captcha.contentType};base64,${captcha.base64}`,
      contentType: captcha.contentType,
      imageBytes: captcha.bytes,
      ...(/^\d{4}$/.test(orgString) ? { captchaText: orgString } : {}),
      pendingSession: session.serialize(),
      pendingSessionExpiresAt: new Date(
        Date.now() + PENDING_SESSION_TTL_MS,
      ).toISOString(),
    };
  } catch (error) {
    throw classifyHncbApiError(error);
  }
}

export function createHncbApiConnector(
  fetcher: HncbFetch = globalThis.fetch.bind(globalThis),
  recognizeCaptcha?: (
    imageBytes: ArrayBuffer,
    contentType: string,
  ) => Promise<string>,
  options: HncbApiPrepareOptions = {},
) {
  return {
    id: "hncb" as const,
    name: "華南銀行",

    async sync(
      config: HncbApiConfig,
      _cursor?: string,
      syncOptions: HncbApiSyncOptions = {},
    ): Promise<SyncResult<never> & { payloads: HncbApiPayloads }> {
      const credentials = requireHncbApiCredentials(config);
      const sleep = options.sleep ?? defaultSleep;
      try {
        if (config.pendingSession && config.captcha) {
          // 人工驗證碼只送一次，不重試、不改走自動辨識。
          if (
            !config.pendingSessionExpiresAt ||
            new Date(config.pendingSessionExpiresAt).getTime() <= Date.now()
          ) {
            throw new HncbVerificationRequiredError(
              "華南圖形驗證碼已逾時，請重新取得驗證碼。",
            );
          }
          if (!/^\d{4}$/.test(config.captcha)) {
            throw new HncbVerificationRequiredError(
              "請輸入華南圖片中的四位數字驗證碼。",
            );
          }
          syncOptions.signal?.throwIfAborted();
          const session = HncbIxteinSession.deserialize(
            config.pendingSession,
            fetcher,
            syncOptions.signal,
          );
          return await loginAndFetch(
            session,
            credentials,
            config.captcha,
            sleep,
          );
        }
        // 明文（captchaOrgString）被銀行拒絕後，下一輪改走 OCR 辨識新圖，
        // 不再信任明文；無 OCR 可用時才退回明文。帳密錯誤不經此重試。
        let orgStringRejected = false;
        return await runAutoCaptchaAttempts(
          async () => {
            const prepared = await prepareHncbApiCaptcha(config, fetcher, {
              ...options,
              signal: syncOptions.signal ?? options.signal,
            });
            let captcha: string;
            let source: "org_string" | "ocr";
            if (
              prepared.captchaText &&
              !(orgStringRejected && recognizeCaptcha)
            ) {
              captcha = prepared.captchaText;
              source = "org_string";
            } else {
              if (!recognizeCaptcha) {
                throw new HncbVerificationRequiredError(
                  "華南銀行同步需要先完成圖形驗證。",
                );
              }
              captcha = await recognizeCaptcha(
                prepared.imageBytes,
                prepared.contentType,
              );
              source = "ocr";
              if (!/^\d{4}$/.test(captcha)) {
                throw new CaptchaUnreadableError();
              }
            }
            // 只記來源不記值，供日後分辨明文失效或 OCR 辨錯。
            logHncbApiEvent("captcha_source", { stage: "login", source });
            syncOptions.signal?.throwIfAborted();
            const session = HncbIxteinSession.deserialize(
              prepared.pendingSession,
              fetcher,
              syncOptions.signal,
            );
            try {
              return await loginAndFetch(session, credentials, captcha, sleep);
            } catch (error) {
              if (
                source === "org_string" &&
                error instanceof HncbCaptchaRejectedError
              ) {
                orgStringRejected = true;
              }
              throw error;
            }
          },
          {
            connectorId: "hncb",
            connectorName: "華南銀行",
            isCaptchaRejected: (error) =>
              error instanceof HncbCaptchaRejectedError,
            exhausted: (message) => new HncbVerificationRequiredError(message),
          },
        );
      } catch (error) {
        throw classifyHncbApiError(error);
      }
    },
  };
}

async function loginAndFetch(
  session: HncbIxteinSession,
  credentials: HncbCredentials,
  captcha: string,
  sleep: (ms: number) => Promise<void>,
): Promise<SyncResult<never> & { payloads: HncbApiPayloads }> {
  try {
    return await loginAndFetchOnce(session, credentials, captcha, sleep);
  } finally {
    // 已登入才登出；登出失敗只 log，不影響同步結果、不重試登入。
    await session.logout();
  }
}

async function loginAndFetchOnce(
  session: HncbIxteinSession,
  credentials: HncbCredentials,
  captcha: string,
  sleep: (ms: number) => Promise<void>,
): Promise<SyncResult<never> & { payloads: HncbApiPayloads }> {
  await session.login(credentials, captcha);
  reportSyncProgress("fetching");
  // 串行呼叫：x-auth-token 與 txnToken 每回應都可能輪替，不可平行共用 session。
  const home = await requiredRsData(session, LOGIN_HOME_PATH, {}, sleep);
  const depositOverview = await requiredRsData(
    session,
    DEPOSIT_OVERVIEW_PATH,
    {},
    sleep,
  );
  const foreignDepositOverview = await optionalRsData(
    session,
    FOREIGN_DEPOSIT_OVERVIEW_PATH,
    {},
  );
  const creditCardOverview = await requiredRsData(
    session,
    CREDIT_CARD_OVERVIEW_PATH,
    {},
    sleep,
  );
  const creditCardUnbilled = await requiredRsData(
    session,
    CREDIT_CARD_UNBILLED_PATH,
    { billType: "1", dataType: "1" },
    sleep,
  );
  const creditCardBills = await fetchCreditCardBills(session);
  const loans = await optionalRsData(session, LOAN_OVERVIEW_PATH, {});
  const payloads: HncbApiPayloads = {
    home,
    depositOverview,
    ...(foreignDepositOverview ? { foreignDepositOverview } : {}),
    creditCardOverview,
    creditCardUnbilled,
    creditCardBills,
    ...(loans ? { loans } : {}),
  };
  return {
    records: [],
    payloads,
    cursor: JSON.stringify({ syncedAt: new Date().toISOString() }),
  };
}

/**
 * 近 BANK_SYNC_MONTHS 期帳單。App 原始流程（mccqu003 module）首查送
 * {billType, currentBill:true} 不帶年月，由回傳 billData 的
 * billYear/billMonth 產生可選月份清單（數值型），選月查詢送
 * fullQuery:false，明細截斷（moreDataFlag）才補 fullQuery:true。
 * 不可先呼叫 mccqu003/home 猜錨點、更不可用日曆當月猜測：實測
 * home 錨點後 querybill 先回 VAL0022、改數值型後回 VAL0014。
 * VAL0014/VAL0022 視為該期無帳單：當期首查回此碼（沒有帳單或
 * 沒有信用卡的使用者可能遇到）回空帳單，其餘已抓資料照常寫入；
 * 逐月查詢回此碼略過該期。逐月查詢若 session 失效（SYS0006 等），
 * 停止後續月份並保留已抓帳單，不中斷整次同步；當期首查即失效
 * 時回空帳單。明細截斷補查 fullQuery 失敗時保留已取得的截斷版
 * 帳單，不因補查失敗丟掉整期。
 */
async function fetchCreditCardBills(
  session: HncbIxteinSession,
): Promise<JsonRecord[]> {
  let current: JsonRecord;
  try {
    current = await session.callRsData(
      CREDIT_CARD_BILL_PATH,
      { billType: "1", currentBill: true },
      { newTxn: true },
    );
  } catch (error) {
    if (error instanceof HncbSessionExpiredError || isNoBillError(error)) {
      // 首查無帳單或 session 失效：回空帳單，存款等已抓資料照常完成。
      logHncbApiEvent("bill_month_skipped", {
        stage: "mccqu003",
        code: error.code,
      });
      return [];
    }
    throw error;
  }
  const currentBill = recordAt(current, "billData");
  // 診斷：只記欄位名與年月型別，不記任何值。
  logHncbApiEvent("bill_current_shape", {
    stage: "mccqu003",
    fields: Object.keys(currentBill).sort().join(","),
    billYearType: typeof currentBill.billYear,
    billMonthType: typeof currentBill.billMonth,
  });
  let year = numberValue(currentBill.billYear);
  let month = numberValue(currentBill.billMonth);
  if (
    currentBill.moreDataFlag === true &&
    year >= 2000 &&
    month >= 1 &&
    month <= 12
  ) {
    try {
      current = await session.callRsData(
        CREDIT_CARD_BILL_PATH,
        { billType: "1", billYear: year, billMonth: month, fullQuery: true },
        { newTxn: true },
      );
    } catch (error) {
      if (
        !(error instanceof HncbSessionExpiredError) &&
        !isNoBillError(error)
      ) {
        throw error;
      }
      logHncbApiEvent("bill_month_skipped", {
        stage: "mccqu003",
        code: error.code,
      });
      return [current];
    }
  }
  const bills: JsonRecord[] = [current];
  if (year < 2000 || month < 1 || month > 12) return bills;
  for (let offset = 1; offset < BANK_SYNC_MONTHS; offset += 1) {
    month -= 1;
    if (month === 0) {
      month = 12;
      year -= 1;
    }
    try {
      let bill = await session.callRsData(
        CREDIT_CARD_BILL_PATH,
        { billType: "1", billYear: year, billMonth: month, fullQuery: false },
        { newTxn: true },
      );
      if (recordAt(bill, "billData").moreDataFlag === true) {
        try {
          bill = await session.callRsData(
            CREDIT_CARD_BILL_PATH,
            {
              billType: "1",
              billYear: year,
              billMonth: month,
              fullQuery: true,
            },
            { newTxn: true },
          );
        } catch (error) {
          if (
            !(error instanceof HncbSessionExpiredError) &&
            !isNoBillError(error)
          ) {
            throw error;
          }
          // 補查失敗保留截斷版帳單；session 失效時後續月份也不再查。
          logHncbApiEvent("bill_month_skipped", {
            stage: "mccqu003",
            code: error.code,
          });
          bills.push(bill);
          if (error instanceof HncbSessionExpiredError) break;
          continue;
        }
      }
      bills.push(bill);
    } catch (error) {
      if (isNoBillError(error)) {
        logHncbApiEvent("bill_month_skipped", {
          stage: "mccqu003",
          code: error.code,
        });
      } else if (error instanceof HncbSessionExpiredError) {
        // session 已失效，後續月份必然同樣失敗；保留已抓帳單完成同步。
        logHncbApiEvent("bill_month_skipped", {
          stage: "mccqu003",
          code: error.code,
        });
        break;
      } else {
        throw error;
      }
    }
  }
  return bills;
}

/** VAL0014／VAL0022：該期查無帳單，視為空帳單而非同步失敗。 */
function isNoBillError(error: unknown): error is HncbAdapterRejectedError {
  return (
    error instanceof HncbAdapterRejectedError &&
    (error.code === "VAL0014" || error.code === "VAL0022")
  );
}

/** adapter 信封 code 非 0000；保留 code 供呼叫端分類（如 VAL0022 無此期帳單）。 */
class HncbAdapterRejectedError extends HncbConnectionError {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "HncbAdapterRejectedError";
  }
}

/** 必要端點 session 失效後各次重試前的等待；長度即最多重試次數。 */
const SESSION_RETRY_BACKOFF_MS = [1_500, 3_000, 5_000] as const;

/**
 * 必要端點（首頁／台幣存款／信用卡總覽／未出帳）回 session 失效碼
 * （SYS0006 等）時，實測同一流程時好時壞：略過 onboarding 後立即查詢
 * 會回 SYS0006，稍候同一 session 即恢復，屬 server 端狀態尚未生效的
 * 間歇現象，非帳密問題。不重新登入（避免重複登入踢 session 與鎖定
 * 風險），改以遞增間隔等待，比照 App gotoHomePage 回首頁刷新
 * （mhmqu001/home）後重試該端點；次數用盡才回報一般連線失敗
 * （HncbSessionExpiredError），讓下次排程再試，不停掉自動同步。
 */
async function requiredRsData(
  session: HncbIxteinSession,
  path: string,
  rqData: JsonRecord,
  sleep: (ms: number) => Promise<void>,
): Promise<JsonRecord> {
  for (let retry = 0; ; retry += 1) {
    try {
      if (retry > 0 && path !== LOGIN_HOME_PATH) {
        await session.callRsData(LOGIN_HOME_PATH, {}, { newTxn: true });
      }
      return await session.callRsData(path, rqData, { newTxn: true });
    } catch (error) {
      if (
        !(error instanceof HncbSessionExpiredError) ||
        retry >= SESSION_RETRY_BACKOFF_MS.length
      ) {
        throw error;
      }
      logHncbApiEvent("required_fetch_session_retry", {
        stage: pageIdOf(path),
        code: error.code,
        attempt: String(retry + 1),
      });
      await sleep(SESSION_RETRY_BACKOFF_MS[retry]);
    }
  }
}

/** 附加資料（外幣／貸款）失敗略過該區塊，但需使用者處理的錯誤中止整次同步。 */
async function optionalRsData(
  session: HncbIxteinSession,
  path: string,
  rqData: JsonRecord,
): Promise<JsonRecord | undefined> {
  try {
    return await session.callRsData(path, rqData, { newTxn: true });
  } catch (error) {
    // session 失效屬一般連線失敗，略過附加區塊保留已抓資料完成同步；
    // 需使用者處理的錯誤（帳密／驗證）仍中止整次同步。
    if (error instanceof HncbVerificationRequiredError) {
      throw error;
    }
    logHncbApiEvent("optional_fetch_failed", { stage: pageIdOf(path) });
    return undefined;
  }
}

class HncbIxteinSession {
  private accessToken = "";
  private fixNumberS = "";
  private enableChecksum = true;
  private enableEncrypt = true;
  private readonly deviceCode: string;
  private readonly randomNumber: string;
  private sessionPk: string = crypto.randomUUID();
  private txnToken = "mfpInit";
  private txnIxd: string = crypto.randomUUID();
  private cipher: HncbCipherToken = FALLBACK_ICIPHER;
  private queue: Promise<void> = Promise.resolve();
  private loggedIn = false;

  constructor(
    private readonly fetcher: HncbFetch,
    config: Pick<HncbApiConfig, "deviceCode" | "randomNumber"> = {},
    private readonly signal?: AbortSignal,
  ) {
    this.deviceCode = isNonEmptyString(config.deviceCode)
      ? config.deviceCode
      : crypto.randomUUID();
    this.randomNumber = isNonEmptyString(config.randomNumber)
      ? config.randomNumber
      : crypto.randomUUID();
  }

  static deserialize(
    serialized: string,
    fetcher: HncbFetch,
    signal?: AbortSignal,
  ) {
    let state: HncbSessionState;
    try {
      state = JSON.parse(serialized) as HncbSessionState;
    } catch {
      throw new HncbVerificationRequiredError(
        "華南驗證工作階段格式無效，請重新取得圖形驗證碼。",
      );
    }
    if (
      state.version !== 1 ||
      !isNonEmptyString(state.accessToken) ||
      !isNonEmptyString(state.fixNumberS) ||
      !isNonEmptyString(state.deviceCode) ||
      !isNonEmptyString(state.randomNumber) ||
      !isNonEmptyString(state.sessionPk) ||
      !isRecord(state.cipher) ||
      !isNonEmptyString(state.cipher.modulus) ||
      !isNonEmptyString(state.cipher.exponent)
    ) {
      throw new HncbVerificationRequiredError(
        "華南驗證工作階段已失效，請重新取得圖形驗證碼。",
      );
    }
    const session = new HncbIxteinSession(
      fetcher,
      {
        deviceCode: state.deviceCode,
        randomNumber: state.randomNumber,
      },
      signal,
    );
    session.accessToken = state.accessToken;
    session.fixNumberS = state.fixNumberS;
    session.enableChecksum = state.enableChecksum !== false;
    session.enableEncrypt = state.enableEncrypt !== false;
    session.sessionPk = state.sessionPk;
    session.txnToken = isNonEmptyString(state.txnToken)
      ? state.txnToken
      : "mfpInit";
    session.txnIxd = isNonEmptyString(state.txnIxd)
      ? state.txnIxd
      : crypto.randomUUID();
    session.cipher = state.cipher;
    return session;
  }

  serialize(): string {
    const state: HncbSessionState = {
      version: 1,
      accessToken: this.accessToken,
      fixNumberS: this.fixNumberS,
      enableChecksum: this.enableChecksum,
      enableEncrypt: this.enableEncrypt,
      deviceCode: this.deviceCode,
      randomNumber: this.randomNumber,
      sessionPk: this.sessionPk,
      txnToken: this.txnToken,
      txnIxd: this.txnIxd,
      cipher: this.cipher,
    };
    return JSON.stringify(state);
  }

  async bootstrap() {
    const query = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: HNCB_CLIENT_ID,
      client_secret: HNCB_CLIENT_SECRET,
    });
    const oauth = await this.requestJson(
      `${HNCB_SERVER_URL}/oauth/token?${query.toString()}`,
      { method: "GET", headers: { Accept: "application/json" } },
      "oauth",
    );
    this.accessToken = stringValue(oauth.access_token);
    if (!this.accessToken) {
      throw new HncbConnectionError("華南銀行 App API 初始化失敗。");
    }
    const init = await this.requestJson(
      `${HNCB_SERVER_URL}/main/init`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.accessToken}`,
        },
        body: JSON.stringify({
          application: HNCB_CLIENT_ID,
          deviceCode: this.deviceCode,
          deviceManufacturer: HNCB_DEVICE_MANUFACTURER,
          deviceModel: HNCB_DEVICE_MODEL,
          devicePlatform: HNCB_DEVICE_PLATFORM,
          deviceVersion: HNCB_DEVICE_VERSION,
          deviceToken: "",
          pclientTime: taipeiTimestamp(new Date()),
          randomNumber: this.randomNumber,
        }),
      },
      "init",
    );
    this.fixNumberS = stringValue(init.fixNumberS);
    if (![16, 24, 32].includes(this.fixNumberS.length)) {
      throw new HncbConnectionError("華南銀行 App API 初始化失敗。");
    }
    const clientParameter = recordAt(init, "clientParameter");
    if (typeof clientParameter.enableChecksum === "string") {
      this.enableChecksum = clientParameter.enableChecksum === "Y";
    }
    if (typeof clientParameter.enableEncrypt === "string") {
      this.enableEncrypt = clientParameter.enableEncrypt === "Y";
    }
    logHncbApiEvent("handshake", {
      stage: "init",
      code: safeCode(init.statusCode),
    });
  }

  captureCipher(home: JsonRecord) {
    const token = recordAt(home, "icipherToken");
    const modulus = stringValue(token.modulus);
    const exponent = stringValue(token.exponent);
    if (/^[0-9a-fA-F]+$/.test(modulus) && /^[0-9a-fA-F]+$/.test(exponent)) {
      this.cipher = { modulus, exponent };
    }
  }

  async login(credentials: HncbCredentials, captcha: string) {
    this.signal?.throwIfAborted();
    const envelope = await this.call(
      LOGIN_PATH,
      {
        authType: "0",
        loginType: 1,
        userId: credentials.userId,
        userName: credentials.account,
        pcode: encryptHncbPcode(
          credentials.userId,
          credentials.password,
          this.cipher,
        ),
        appVersion: HNCB_DETAIL_VERSION,
        captcha,
      },
      { async: true },
    );
    await this.handleLoginEnvelope(envelope, {
      agreementDone: false,
      doubleLoginDone: false,
    });
  }

  /**
   * 比照 App doLogout：async 呼叫 mhmot002/home（空 rqData），
   * 成功與失敗都清本地登入狀態。未登入不呼叫；失敗只 log，
   * 不丟錯、不重試，避免影響同步結果或觸發重新登入。
   */
  async logout(): Promise<void> {
    if (!this.loggedIn) return;
    this.loggedIn = false;
    try {
      const envelope = await this.call(LOGOUT_PATH, {}, { async: true });
      logHncbApiEvent("logout_result", {
        stage: "mhmot002",
        code: safeCode(envelope.code),
      });
    } catch {
      logHncbApiEvent("logout_result", {
        stage: "mhmot002",
        code: "error",
      });
    }
  }

  private async handleLoginEnvelope(
    envelope: JsonRecord,
    done: { agreementDone: boolean; doubleLoginDone: boolean },
  ): Promise<void> {
    const code = stringValue(envelope.code);
    if (code !== "0000") {
      throw classifyLoginFailure(envelope);
    }
    const rsData = recordAt(envelope, "rsData");
    const loginRs = recordAt(rsData, "loginRs");
    if (loginRs.success !== true) {
      throw classifyLoginRsFailure(loginRs, envelope);
    }
    this.loggedIn = true;
    const actionId = stringValue(rsData.actionId);
    logHncbApiEvent("login_result", { stage: "login", code: actionId });
    switch (actionId) {
      case "1":
        return;
      case "10":
        // 快速登入設定 onboarding 未完成時 server 擋資料交易
        // （mtxqu001 回 SYS0006，App 收到此碼會清除登入狀態）。
        // 比照 App「下次再設定」：進 onboarding 頁、nexttime 略過後
        // 直接回首頁查資料，不呼叫推播註冊端點（無推播 token 會回
        // NOS9999，且不希望在 server 留下推播註冊副作用）。
        await this.skipOnboarding();
        return;
      case "2": {
        if (done.agreementDone) {
          throw new HncbVerificationRequiredError(
            "華南銀行要求同意服務條款，請先使用官方 App 完成後再同步。",
          );
        }
        const next = await this.call(
          AGREEMENT_LOGIN_PATH,
          { agree: "Y", member: "" },
          { async: true },
        );
        return this.handleLoginEnvelope(next, {
          ...done,
          agreementDone: true,
        });
      }
      case "9": {
        if (done.doubleLoginDone) {
          throw new HncbVerificationRequiredError(
            "華南銀行偵測到其他登入中的工作階段，請先登出後再同步。",
          );
        }
        // doublelogin 會踢掉使用者在 App／網銀的既有登入。
        const next = await this.call(DOUBLE_LOGIN_PATH, {}, { async: true });
        return this.handleLoginEnvelope(next, {
          ...done,
          doubleLoginDone: true,
        });
      }
      case "3":
        throw new HncbVerificationRequiredError(
          "華南銀行帳號尚未開通網路銀行，請先使用官方 App 或網銀完成開通後再同步。",
        );
      case "4":
        throw new HncbVerificationRequiredError(
          "華南銀行要求變更使用者代號，請先使用官方 App 完成後再同步。",
        );
      case "5":
        throw new HncbVerificationRequiredError(
          "華南銀行要求變更密碼，請先使用官方 App 完成後再同步。",
        );
      case "6":
      case "7":
        throw new HncbVerificationRequiredError(
          "華南銀行快速登入已被停用或需重新綁定，請先使用官方 App 處理後再同步。",
        );
      default:
        throw new HncbConnectionError(
          "華南登入後沒有取得明確回應，已停止重試，請稍後再試。",
        );
    }
  }

  /**
   * actionId 10 onboarding 略過流程：進 onboarding 頁後以
   * sendAndReceiveAsync 送 nexttime（不論成功與否都進下一頁），
   * 之後直接回首頁查資料。刻意不呼叫 pushnotificationsetting／
   * pushnotificationresult：無真實推播 token 註冊會回 NOS9999，
   * 且不希望在 server 留下推播註冊副作用。
   * onboarding 完成狀態未記錄，每次登入仍回 actionId 10。
   */
  private async skipOnboarding(): Promise<void> {
    const steps: Array<{
      step: string;
      path: string;
      rqData: JsonRecord;
      options: { async?: boolean; newTxn?: boolean };
    }> = [
      {
        step: "home",
        path: ONBOARDING_HOME_PATH,
        rqData: {},
        options: { newTxn: true },
      },
      {
        step: "nexttime",
        path: ONBOARDING_NEXT_TIME_PATH,
        rqData: {},
        options: { async: true },
      },
    ];
    for (const { step, path, rqData, options } of steps) {
      const envelope = await this.call(path, rqData, options);
      logHncbApiEvent("onboarding_step", {
        stage: step,
        code: safeCode(envelope.code),
      });
    }
  }

  /** 呼叫 adapter 並回傳解密後信封；串行執行以維持 token 鏈。 */
  call(
    path: string,
    rqData: JsonRecord,
    options: { async?: boolean; newTxn?: boolean } = {},
  ): Promise<JsonRecord> {
    const run = () => this.callInternal(path, rqData, options);
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async callRsData(
    path: string,
    rqData: JsonRecord,
    options: { async?: boolean; newTxn?: boolean } = {},
  ): Promise<JsonRecord> {
    const envelope = await this.call(path, rqData, options);
    const code = stringValue(envelope.code);
    if (code !== "0000") {
      throw classifyEnvelopeFailure(envelope, path);
    }
    if (!isRecord(envelope.rsData)) {
      throw new HncbConnectionError("華南銀行服務回應格式已變更。");
    }
    return envelope.rsData;
  }

  private async callInternal(
    path: string,
    rqData: JsonRecord,
    options: { async?: boolean; newTxn?: boolean },
  ): Promise<JsonRecord> {
    if (options.newTxn) this.txnIxd = crypto.randomUUID();
    const segments = path.split("/").filter((segment) => segment.length > 0);
    // 欄位順序即 App prepareRq 賦值順序，checksum 與 AES 都吃此字串，不可重排。
    const envelope: JsonRecord = {
      sessionId: this.sessionPk,
      txnIxd: this.txnIxd,
      trackingIxd: crypto.randomUUID(),
      deviceUKey: this.deviceCode,
      model: HNCB_DEVICE_MODEL,
      platform: HNCB_DEVICE_PLATFORM,
      version: HNCB_DEVICE_VERSION,
      network: "wifi",
      fromSys: "NMB",
      clientSysId: "NMB",
      appVersion: HNCB_APP_VERSION,
      clientTime: Date.now(),
      token: options.async ? "#" : this.txnToken,
      locale: "zh_TW",
      rqData,
      pageId: segments[1] ?? "",
      pageNo: segments[2] ?? "",
      actionType: "0",
    };
    const plain = JSON.stringify(envelope);
    const body = this.enableEncrypt
      ? JSON.stringify({
          data: encryptHncbIxteinData(plain, this.fixNumberS),
          random: this.randomNumber,
        })
      : plain;
    const response = await this.requestRaw(
      `${HNCB_SERVER_URL}/adapters/${HNCB_CLIENT_ID}/txns${path}`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.accessToken}`,
          checksum: this.enableChecksum ? hncbMd5Checksum(plain) : "",
          deviceCode: this.deviceCode,
          "x-auth-token": this.sessionPk,
        },
        body,
      },
      pageIdOf(path),
    );
    const nextSessionPk = response.headers.get("x-auth-token");
    if (nextSessionPk) this.sessionPk = nextSessionPk;
    const payload = await readJsonBody(response, pageIdOf(path));
    const decrypted = this.enableEncrypt
      ? decryptResponseEnvelope(payload, this.fixNumberS)
      : payload;
    const nextToken = stringValue(decrypted.token);
    if (nextToken) this.txnToken = nextToken;
    logHncbApiEvent("adapter_result", {
      stage: pageIdOf(path),
      code: safeCode(decrypted.code),
    });
    return decrypted;
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    stage: string,
  ): Promise<JsonRecord> {
    const response = await this.requestRaw(url, init, stage);
    return readJsonBody(response, stage);
  }

  private async requestRaw(
    url: string,
    init: RequestInit,
    stage: string,
  ): Promise<Response> {
    let response: Response;
    try {
      this.signal?.throwIfAborted();
      response = await this.fetcher(url, {
        ...init,
        signal: this.signal
          ? AbortSignal.any([
              AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              this.signal,
            ])
          : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      logHncbApiEvent("request_failed", { stage });
      if (
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
      ) {
        throw new HncbConnectionError("華南銀行服務連線逾時。");
      }
      throw new HncbConnectionError("華南銀行服務暫時無法連線。");
    }
    if (response.status === 401) {
      throw new HncbSessionExpiredError(
        "華南銀行登入工作階段已失效，請重新同步。",
        "401",
      );
    }
    if (!response.ok) {
      throw new HncbConnectionError(
        `華南銀行同步失敗，${await bankHttpFailure(response)}。`,
      );
    }
    return response;
  }
}

async function readJsonBody(
  response: Response,
  stage: string,
): Promise<JsonRecord> {
  const text = await response.text().catch(() => "");
  // App 以 HTML 回應判定系統停機頁。
  if (text.length > 100 && text.slice(0, 100).includes("<html")) {
    throw new HncbConnectionError("華南銀行系統維護中，請稍後再試。");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    logHncbApiEvent("response_not_json", { stage });
    throw new HncbConnectionError("華南銀行服務回應不是有效的 JSON。");
  }
  if (!isRecord(value)) {
    throw new HncbConnectionError("華南銀行服務回應格式已變更。");
  }
  return value;
}

/** 回應 rsData = AES(Base64(JSON 信封))，比請求方向多一層 Base64。 */
function decryptResponseEnvelope(
  payload: JsonRecord,
  fixNumberS: string,
): JsonRecord {
  const cipherText = payload.rsData;
  if (typeof cipherText !== "string" || !cipherText) {
    throw new HncbConnectionError("華南銀行服務回應格式已變更。");
  }
  let value: unknown;
  try {
    value = JSON.parse(decryptHncbIxteinData(cipherText, fixNumberS));
  } catch (error) {
    if (error instanceof HncbConnectionError) throw error;
    throw new HncbConnectionError("華南銀行服務回應格式已變更。");
  }
  if (!isRecord(value)) {
    throw new HncbConnectionError("華南銀行服務回應格式已變更。");
  }
  return value;
}

function classifyLoginFailure(envelope: JsonRecord): Error {
  const errorField = recordAt(envelope, "errorField");
  const desc = stringValue(envelope.desc);
  if (errorField.captcha !== undefined || isCaptchaMessage(desc)) {
    return new HncbCaptchaRejectedError(
      "華南圖形驗證碼錯誤，請重新取得驗證碼。",
    );
  }
  if (isCredentialMessage(desc)) {
    return new HncbCredentialRejectedError(
      "華南銀行身分證字號、代號或密碼錯誤。",
    );
  }
  return classifyEnvelopeFailure(envelope, LOGIN_PATH);
}

function classifyLoginRsFailure(
  loginRs: JsonRecord,
  envelope: JsonRecord,
): Error {
  const errorCode = stringValue(loginRs.errorCode);
  const errorDesc = stringValue(loginRs.errorDesc);
  if (isCaptchaMessage(errorDesc)) {
    return new HncbCaptchaRejectedError(
      "華南圖形驗證碼錯誤，請重新取得驗證碼。",
    );
  }
  if (
    errorCode === "666" ||
    errorCode === "U861" ||
    isCredentialMessage(errorDesc)
  ) {
    return new HncbCredentialRejectedError(
      "華南銀行身分證字號、代號或密碼錯誤，或帳號已被鎖定，請確認後再同步。",
    );
  }
  logHncbApiEvent("login_rejected", {
    stage: "login",
    code: safeCode(errorCode || envelope.code),
  });
  const reason = bankServiceReason(errorDesc);
  return new HncbVerificationRequiredError(
    reason
      ? `華南銀行登入未成功：${reason}。`
      : "華南銀行登入未成功，請先使用官方 App 確認帳號狀態後再同步。",
  );
}

function classifyEnvelopeFailure(envelope: JsonRecord, path: string): Error {
  const code = stringValue(envelope.code);
  const desc = stringValue(envelope.desc);
  const warning = stringValue(envelope.warningMessage);
  logHncbApiEvent("adapter_rejected", {
    stage: pageIdOf(path),
    code: safeCode(code),
  });
  if (SESSION_EXPIRED_CODES.has(code)) {
    return new HncbSessionExpiredError(
      "華南銀行登入工作階段已失效，請重新同步。",
      code,
    );
  }
  if (warning.startsWith("sysstop")) {
    return new HncbConnectionError("華南銀行系統維護中，請稍後再試。");
  }
  const reason = bankServiceReason(desc);
  return new HncbAdapterRejectedError(
    reason
      ? `華南銀行同步失敗：${reason}。`
      : "華南銀行同步暫時無法完成，請稍後再試。",
    code,
  );
}

function isCaptchaMessage(text: string): boolean {
  return /驗證碼.*(錯|不符|失敗|過期|逾時)|captcha/i.test(text);
}

function isCredentialMessage(text: string): boolean {
  return /密碼錯誤|代號錯誤|使用者代號或密碼|帳號密碼不符|(身分證|統編).*(錯|不符)|帳號.*鎖定|登入失敗次數/.test(
    text,
  );
}

/**
 * captchaImgString 支援 data URL、含 mime 前綴的
 * base64 與純 base64 三種形式；無法解析時丟 ConnectionError。
 */
function parseCaptchaImage(value: unknown): {
  contentType: string;
  base64: string;
  bytes: ArrayBuffer;
} {
  if (typeof value !== "string" || !value.trim()) {
    throw new HncbConnectionError("華南圖形驗證碼回應格式已變更。");
  }
  const text = value.trim();
  let contentType = "";
  let base64 = "";
  const dataUrl = text.match(/^data:([^;,]+)(?:;base64)?,([\s\S]+)$/);
  const mimePrefixed = text.match(
    /^(image\/[A-Za-z0-9.+-]+);base64,([\s\S]+)$/,
  );
  if (dataUrl) {
    contentType = dataUrl[1].trim().toLowerCase();
    base64 = dataUrl[2];
  } else if (mimePrefixed) {
    contentType = mimePrefixed[1].toLowerCase();
    base64 = mimePrefixed[2];
  } else {
    base64 = text;
  }
  base64 = base64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
    throw new HncbConnectionError("華南圖形驗證碼回應格式已變更。");
  }
  let bytes: Uint8Array;
  try {
    const binary = forge.util.decode64(base64);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
  } catch {
    throw new HncbConnectionError("華南圖形驗證碼無法解碼。");
  }
  if (bytes.length === 0) {
    throw new HncbConnectionError("華南圖形驗證碼回應格式已變更。");
  }
  if (!contentType.startsWith("image/")) {
    contentType = sniffImageContentType(bytes);
  }
  return {
    contentType,
    base64,
    bytes: bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  };
}

function sniffImageContentType(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45
  ) {
    return "image/webp";
  }
  return "image/jpeg";
}

/** Ixtein checksum：明文信封 JSON 字串的 MD5 小寫 hex。 */
export function hncbMd5Checksum(plainEnvelope: string): string {
  return forge.md.md5.create().update(plainEnvelope, "utf8").digest().toHex();
}

/** 請求加密：AES-ECB-PKCS7，key 為 fixNumberS 的 UTF-8 bytes，輸出 Base64。 */
export function encryptHncbIxteinData(
  plainEnvelope: string,
  fixNumberS: string,
): string {
  const cipher = forge.cipher.createCipher("AES-ECB", fixNumberS);
  cipher.start({ iv: "" });
  cipher.update(forge.util.createBuffer(plainEnvelope, "utf8"));
  if (!cipher.finish()) {
    throw new HncbConnectionError("華南銀行請求加密失敗。");
  }
  return forge.util.encode64(cipher.output.getBytes());
}

/**
 * 回應解密：AES-ECB-PKCS7 解密後多一層 Base64，得到 JSON 信封字串。
 * 輸入為回應 body 的 rsData 密文字串。
 */
export function decryptHncbIxteinData(
  cipherText: string,
  fixNumberS: string,
): string {
  const decipher = forge.cipher.createDecipher("AES-ECB", fixNumberS);
  decipher.start({ iv: "" });
  decipher.update(forge.util.createBuffer(forge.util.decode64(cipherText)));
  if (!decipher.finish()) {
    throw new HncbConnectionError("華南銀行回應解密失敗。");
  }
  const base64 = decipher.output.toString();
  try {
    return forge.util.decodeUtf8(forge.util.decode64(base64));
  } catch {
    throw new HncbConnectionError("華南銀行回應解密失敗。");
  }
}

/**
 * E2E 密碼加密（App getEncryptValue，loginType=1）：
 * pcode = paddedUserId/encIxd/encPxd1/encPxd2或空/encSessionKey。
 * sessionKey 未提供時隨機產生，並依 App 規則在 RSA 密文 hex 第 254–255
 * 字元為 "00" 時重產，確保密文長度足夠。
 */
export function encryptHncbPcode(
  userId: string,
  password: string,
  cipher: HncbCipherToken,
  sessionKey?: string,
): string {
  if (
    !/^[0-9a-fA-F]+$/.test(cipher.modulus) ||
    !/^[0-9a-fA-F]+$/.test(cipher.exponent)
  ) {
    throw new HncbConnectionError("華南銀行登入加密參數格式已變更。");
  }
  if (password.length > 16) {
    throw new HncbVerificationRequiredError(
      "華南銀行網路銀行密碼長度不符，請確認設定後再同步。",
    );
  }
  let key = sessionKey;
  let encryptedSessionKey = "";
  for (let attempt = 0; attempt < 100; attempt += 1) {
    key ??= generateSessionKey();
    encryptedSessionKey = encryptSessionKey(key, cipher);
    if (sessionKey !== undefined) break;
    if (encryptedSessionKey.substring(254, 256) !== "00") break;
    key = undefined;
  }
  const sessionKeyValue = key as string;
  const keyBytes = forge.util.hexToBytes(sessionKeyHex(sessionKeyValue));
  const tripleDesKey = keyBytes + keyBytes.slice(0, 8);
  const paddedUserId = (userId || "none").padEnd(16, " ").slice(0, 16);
  const encIxd = tripleDesEncrypt("3DES-ECB", tripleDesKey, "", paddedUserId);
  const paddedPassword = password.padEnd(16, "|");
  const encPxd1 = tripleDesEncrypt(
    "3DES-CBC",
    tripleDesKey,
    "\0".repeat(8),
    paddedPassword.slice(0, 8),
  );
  const encPxd2 =
    password.length <= 8
      ? ""
      : tripleDesEncrypt(
          "3DES-CBC",
          tripleDesKey,
          "\0".repeat(8),
          paddedPassword.slice(8, 16),
        );
  return [paddedUserId, encIxd, encPxd1, encPxd2, encryptedSessionKey].join(
    "/",
  );
}

const SESSION_KEY_CHARSET = "ABCDEF01234567890";

function generateSessionKey(): string {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  return Array.from(
    random,
    (byte) => SESSION_KEY_CHARSET[byte % SESSION_KEY_CHARSET.length],
  ).join("");
}

/** sessionKey 逐字 hex 編碼後第一個 hex 字元換成 0（32 hex 字元）。 */
function sessionKeyHex(sessionKey: string): string {
  const hexUpper = Array.from(sessionKey, (char) =>
    char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  ).join("");
  return `0${hexUpper.substring(1)}`;
}

/** Raw RSA：明文恰為 modulus 長度（128 bytes），無 PKCS#1 padding。 */
function encryptSessionKey(
  sessionKey: string,
  cipher: HncbCipherToken,
): string {
  const plainHex = sessionKeyHex(sessionKey) + "0".repeat(224);
  const message = BigInt(`0x${plainHex}`);
  const exponent = BigInt(`0x${cipher.exponent}`);
  const modulus = BigInt(`0x${cipher.modulus}`);
  let result = 1n;
  let base = message % modulus;
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    power >>= 1n;
  }
  let hex = result.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  return hex.padEnd(512, "0");
}

/** 3DES-EDE 無 padding：明文恰為 8 的倍數時不加塊（App padding 模式行為）。 */
function tripleDesEncrypt(
  algorithm: "3DES-ECB" | "3DES-CBC",
  key: string,
  iv: string,
  plain: string,
): string {
  if (plain.length % 8 !== 0) {
    throw new HncbConnectionError("華南銀行登入資料加密失敗。");
  }
  const cipher = forge.cipher.createCipher(algorithm, key);
  cipher.start({ iv });
  cipher.update(forge.util.createBuffer(plain, "utf8"));
  const finish = cipher.finish as (pad?: () => boolean) => boolean;
  if (!finish.call(cipher, () => true)) {
    throw new HncbConnectionError("華南銀行登入資料加密失敗。");
  }
  return cipher.output.toHex().toUpperCase();
}

function pageIdOf(path: string): string {
  return (
    path.split("/").filter((segment) => segment.length > 0)[1] ?? "unknown"
  );
}

function taipeiTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

/** log 只記 event／stage／code，不記帳密、token 或完整帳號。 */
function logHncbApiEvent(
  event: string,
  fields: { stage: string; code?: string; [key: string]: string | undefined },
) {
  console.warn(
    JSON.stringify({
      event: `hncb_api_${event}`,
      connectorId: "hncb",
      ...fields,
    }),
  );
}

function safeCode(value: unknown): string {
  const code = stringValue(value);
  return /^[A-Za-z0-9_-]{1,32}$/.test(code) ? code : "unknown";
}

function recordAt(record: JsonRecord, key: string): JsonRecord {
  return isRecord(record[key]) ? record[key] : {};
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
