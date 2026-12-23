import { queryItem, confirmedNoCard, failedItem } from "../bank-items";
import { bankHttpFailure, bankServiceReason } from "../bank-error";
import type { SourceSyncError, SourceSyncErrorSource } from "../sync-error";
import type { SyncResult } from "../types";
import { reportSyncProgress } from "../sync-progress";

import forge from "node-forge";
import {
  parseMegabankData,
  parseMegabankLoans,
  type MegabankConfig,
  type MegabankPayloads,
} from "./protocol";
import {
  application,
  appVersion,
  clientPublicKey,
  clientToken,
  detailVersion,
} from "./app-settings";
import { BANK_SYNC_MONTHS } from "../sync-window";
import {
  CaptchaUnreadableError,
  runAutoCaptchaAttempts,
} from "../captcha-retry";

const ROOT = "https://mobile.megabank.com.tw/ixtein";
const REQUEST_TIMEOUT_MS = 45_000;
const PENDING_SESSION_TTL_MS = 2 * 60_000;
const OTP_SESSION_TTL_MS = 3 * 60_000;
const MAX_TRANSACTION_PAGES = 20;
type JsonRecord = Record<string, unknown>;
type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
type Credentials = Required<
  Pick<MegabankConfig, "userId" | "account" | "password">
>;
type SessionState = {
  version: 1;
  authenticated?: boolean;
  accessToken: string;
  xAuthToken: string;
  cookies: Record<string, string>;
  deviceCode: string;
  deviceUKey: string;
  seed: string;
  txnToken: string;
  clientNo: string;
};

/** 固定的虛擬裝置識別；後續登入沿用同一組，不代表正式裝置綁定或保證免簡訊。 */
export type MegabankDevice = {
  deviceCode: string;
  deviceUKey: string;
  deviceSeed: string;
};

/** 只允許固定協定欄位；不得傳遞原始回應、裝置識別或工作階段。 */
export type MegabankDiagnostic =
  | {
      event: "megabank_login_result";
      code: string;
      resultType: string;
      highIpFar: boolean | null;
      secondFactorFlag: "Y" | "N" | "unknown";
    }
  | {
      event: "megabank_sms_gate";
      resource: string;
      code: "SYS014";
      action: "request_sms" | "manual_required";
    };

type MegabankSessionOptions = {
  onDevice?: (
    device: MegabankDevice,
    source: "stored" | "generated" | "pending_session",
  ) => Promise<void>;
  onDiagnostic?: (diagnostic: MegabankDiagnostic) => void;
};

export type MegabankCaptchaChallenge = {
  captchaImage: string;
  contentType: string;
  imageBytes: ArrayBuffer;
  pendingSession: string;
  pendingSessionExpiresAt: string;
  device: MegabankDevice;
};

export class MegabankVerificationRequiredError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message: string) {
    super(message);
    this.name = "MegabankVerificationRequiredError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "USER_ACTION_REQUIRED", needsUserAction: true };
  }
}
/** 銀行回覆圖形驗證碼錯誤（0113）；自動同步可換新驗證碼重試。 */
export class MegabankCaptchaRejectedError extends MegabankVerificationRequiredError {
  constructor(message = "兆豐銀行圖形驗證碼錯誤，請重新取得驗證碼。") {
    super(message);
    this.name = "MegabankCaptchaRejectedError";
  }
}
/**
 * 登入後銀行判定為異地登入，已寄出簡訊驗證碼；帶著已登入的工作階段，
 * 讓使用者輸入驗證碼後接續同一次登入。工作階段只供這一次驗證使用。
 */
export class MegabankOtpRequiredError extends MegabankVerificationRequiredError {
  constructor(
    message: string,
    readonly pendingSession: string,
    readonly pendingSessionExpiresAt: string,
    /** 待驗證登入所用的虛擬裝置；自動辨識驗證碼路徑也要保存，供後續登入沿用。 */
    readonly device: MegabankDevice,
  ) {
    super(message);
    this.name = "MegabankOtpRequiredError";
  }

  toSyncError(): SourceSyncError {
    return {
      status: 400,
      code: "MEGABANK_SMS_OTP_REQUIRED",
      needsUserAction: true,
    };
  }
}
export class MegabankOtpInvalidError extends MegabankVerificationRequiredError {
  constructor(
    message: string,
    readonly pendingSession: string,
    readonly pendingSessionExpiresAt: string,
    readonly device: MegabankDevice,
  ) {
    super(message);
    this.name = "MegabankOtpInvalidError";
  }

  toSyncError(): SourceSyncError {
    return { status: 400, code: "MEGABANK_OTP_INVALID", needsUserAction: true };
  }
}
export class MegabankConnectionError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(message = "兆豐銀行服務暫時無法連線。") {
    super(message);
    this.name = "MegabankConnectionError";
  }

  toSyncError(): SourceSyncError {
    return { status: 502, code: "MEGABANK_CONNECTION_FAILED" };
  }
}
export class MegabankProtocolError
  extends Error
  implements SourceSyncErrorSource
{
  constructor(
    message = "兆豐銀行回應格式已變更。",
    readonly code?: string,
    readonly resource?: string,
  ) {
    super(message);
    this.name = "MegabankProtocolError";
  }

  toSyncError(): SourceSyncError {
    return { status: 502, code: "MEGABANK_CONNECTION_FAILED" };
  }
}

export function requireMegabankCredentials(
  config: MegabankConfig,
): Credentials {
  if (!config.userId?.trim() || !config.account?.trim() || !config.password) {
    throw new MegabankVerificationRequiredError(
      "請先儲存兆豐銀行身分證字號、使用者代號與登入密碼。",
    );
  }
  return {
    userId: config.userId.trim().toUpperCase(),
    account: config.account.trim().toUpperCase(),
    password: config.password,
  };
}

export async function prepareMegabankCaptcha(
  config: MegabankConfig,
  fetcher: Fetcher = globalThis.fetch.bind(globalThis),
  options: MegabankSessionOptions = {},
): Promise<MegabankCaptchaChallenge> {
  requireMegabankCredentials(config);
  const device = megabankDevice(config);
  const session = new MegabankSession(fetcher, device, options.onDiagnostic);
  // 先由同步邊界保存裝置，再向銀行建立連線；初始化或 OCR 失敗也不能遺失識別。
  await options.onDevice?.(session.device(), device ? "stored" : "generated");
  await session.bootstrap();
  const image = await session.resource(
    "prelogin",
    "/fco/fco00001/captcha",
    {},
    "fco02003",
    "login",
  );
  const encoded = stringAt(dataAt(image), "image");
  if (!encoded) throw new MegabankProtocolError("兆豐銀行未回傳圖形驗證碼。");
  const data = encoded.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
  if (!/^[A-Za-z0-9+/=]+$/.test(data)) {
    throw new MegabankProtocolError("兆豐銀行圖形驗證碼格式已變更。");
  }
  const bytes = forge.util.decode64(data);
  const imageBytes = Uint8Array.from(bytes, (character) =>
    character.charCodeAt(0),
  ).buffer;
  return {
    captchaImage: `data:image/jpeg;base64,${data}`,
    contentType: "image/jpeg",
    imageBytes,
    pendingSession: session.serialize(),
    pendingSessionExpiresAt: new Date(
      Date.now() + PENDING_SESSION_TTL_MS,
    ).toISOString(),
    device: session.device(),
  };
}

function megabankDevice(config: MegabankConfig): MegabankDevice | undefined {
  return config.deviceCode && config.deviceUKey && config.deviceSeed
    ? {
        deviceCode: config.deviceCode,
        deviceUKey: config.deviceUKey,
        deviceSeed: config.deviceSeed,
      }
    : undefined;
}

export function createMegabankConnector(
  fetcher: Fetcher = globalThis.fetch.bind(globalThis),
  recognizeCaptcha?: (
    bytes: ArrayBuffer,
    contentType: string,
  ) => Promise<string>,
  options: MegabankSessionOptions & { allowOtpRequest?: boolean } = {},
) {
  return {
    id: "megabank" as const,
    name: "兆豐銀行",
    async sync(
      config: MegabankConfig,
      _cursor?: string,
    ): Promise<SyncResult<never>> {
      const credentials = requireMegabankCredentials(config);
      const pending = restorePendingSession(
        config,
        fetcher,
        options.onDiagnostic,
      );
      if (config.otp) {
        if (!pending?.session.isAuthenticated() || !pending.active) {
          await pending?.session.logout();
          throw new MegabankVerificationRequiredError(
            "兆豐銀行簡訊驗證已逾時，請重新取得圖形驗證碼。",
          );
        }
        await options.onDevice?.(pending.session.device(), "pending_session");
        return completeVerifiedSync(
          pending.session,
          config.otp,
          pending.expiresAt,
        );
      }
      // 上一輪等待簡訊驗證碼的登入沒有完成時，先釋放再重新登入；logout 會清掉登入狀態，
      // 所以要先記下原本是否已登入，已登入過的工作階段不能再當成驗證碼 session 重用。
      const pendingWasAuthenticated =
        pending?.session.isAuthenticated() ?? false;
      if (pendingWasAuthenticated) await pending?.session.logout();
      if (pending?.active && !pendingWasAuthenticated) {
        await options.onDevice?.(pending.session.device(), "pending_session");
        const captcha = config.captcha;
        if (!captcha || !/^\d{5}$/.test(captcha)) {
          throw new MegabankVerificationRequiredError(
            "請輸入兆豐銀行圖片中的五位數字驗證碼。",
          );
        }
        return loginAndFetch(pending.session, captcha);
      }
      if (!recognizeCaptcha) {
        throw new MegabankVerificationRequiredError(
          "兆豐銀行同步需要先完成圖形驗證。",
        );
      }
      return runAutoCaptchaAttempts(
        async () => {
          const challenge = await prepareMegabankCaptcha(
            config,
            fetcher,
            options,
          );
          const captcha = await recognizeCaptcha(
            challenge.imageBytes,
            challenge.contentType,
          );
          if (!/^\d{5}$/.test(captcha)) throw new CaptchaUnreadableError();
          return loginAndFetch(
            MegabankSession.deserialize(
              challenge.pendingSession,
              fetcher,
              options.onDiagnostic,
            ),
            captcha,
          );
        },
        {
          connectorId: "megabank",
          connectorName: "兆豐銀行",
          isCaptchaRejected: (error) =>
            error instanceof MegabankCaptchaRejectedError,
          exhausted: (message) =>
            new MegabankVerificationRequiredError(message),
        },
      );

      async function loginAndFetch(session: MegabankSession, captcha: string) {
        let keepSession = false;
        try {
          const gate = await session.login(credentials, captcha);
          if (gate.requiresTwoFactor) {
            throw new MegabankVerificationRequiredError(
              "兆豐銀行要求雙重驗證，連接器尚未支援，請改用官方 App 查詢。",
            );
          }
          try {
            return await fetchMegabankData(session);
          } catch (error) {
            // 異地旗標不一定限制查帳；只有實際權限不足且符合異地驗證條件時才要求簡訊。
            if (
              !(error instanceof MegabankProtocolError) ||
              error.code !== "SYS014" ||
              !gate.highIpFar
            ) {
              throw error;
            }
            options.onDiagnostic?.({
              event: "megabank_sms_gate",
              resource: error.resource ?? "unknown",
              code: "SYS014",
              action: options.allowOtpRequest
                ? "request_sms"
                : "manual_required",
            });
          }
          if (!options.allowOtpRequest) {
            throw new MegabankVerificationRequiredError(
              "兆豐銀行查詢權限不足，且登入回報異地驗證；請改用手動同步完成簡訊驗證。",
            );
          }
          const checkCode = await session.requestVerifyCode("sms");
          keepSession = true;
          throw new MegabankOtpRequiredError(
            `兆豐銀行已寄出簡訊驗證碼${checkCode ? `（簡訊檢核碼 ${checkCode}）` : ""}，請於三分鐘內輸入。`,
            session.serialize(),
            new Date(Date.now() + OTP_SESSION_TTL_MS).toISOString(),
            session.device(),
          );
        } finally {
          if (!keepSession) await session.logout();
        }
      }
    },
  };
}

function restorePendingSession(
  config: MegabankConfig,
  fetcher: Fetcher,
  onDiagnostic?: MegabankSessionOptions["onDiagnostic"],
) {
  if (!config.pendingSession) return undefined;
  const expiresAt = config.pendingSessionExpiresAt ?? "";
  const active = Date.parse(expiresAt) > Date.now();
  try {
    return {
      session: MegabankSession.deserialize(
        config.pendingSession,
        fetcher,
        onDiagnostic,
      ),
      expiresAt,
      active,
    };
  } catch (error) {
    if (active) throw error;
    return undefined;
  }
}

async function completeVerifiedSync(
  session: MegabankSession,
  otp: string,
  expiresAt: string,
): Promise<SyncResult<never>> {
  let keepSession = false;
  try {
    if (!(await session.validateVerifyCode(otp))) {
      keepSession = true;
      throw new MegabankOtpInvalidError(
        "兆豐銀行簡訊驗證碼不正確，請重新輸入。",
        session.serialize(),
        expiresAt,
        session.device(),
      );
    }
    return await fetchMegabankData(session);
  } finally {
    if (!keepSession) await session.logout();
  }
}

async function fetchMegabankData(
  session: MegabankSession,
): Promise<SyncResult<never>> {
  reportSyncProgress("fetching");
  const deposits = await session.resource(
    "megapmb",
    "/fco/fco10001/home",
    { type: "1", refresh: true },
    "fco10001",
    "home",
  );
  if (!Array.isArray(dataAt(deposits).depositInfoList)) {
    throw new MegabankProtocolError("兆豐存款清單格式已變更，未更新資料。");
  }
  const start = new Date();
  start.setMonth(start.getMonth() - BANK_SYNC_MONTHS);
  const startDate = localDate(start);
  const endDate = localDate(new Date());
  const { cardOverview, cardHome, cardNumbers, cardBills, cardTransactions } =
    await queryItem(
      "credit",
      async () => {
        const cardOverview = await session.resource(
          "megapmb",
          "/fco/fco10007/home",
          {},
          "fco10007",
          "home",
        );
        if (!Array.isArray(dataAt(cardOverview).creditCardBillInfoList)) {
          throw new MegabankProtocolError(
            "兆豐信用卡總覽格式已變更，未更新資料。",
          );
        }
        // 帳單總覽沒有資料時仍要向卡片清單確認，不能用合成的空陣列判定無卡。
        const hasCards =
          arrayAt(dataAt(cardOverview), "creditCardBillInfoList").length > 0;
        const cardBills = hasCards
          ? await session.resource(
              "megapmb",
              "/fao/fao01009/home",
              {},
              "fao01009",
              "home",
            )
          : { rsData: {} };
        const billData = dataAt(cardBills);
        if (
          hasCards &&
          !["generalRecordList", "fancyRecordList", "ridoRecordList"].some(
            (key) => Array.isArray(billData[key]),
          )
        ) {
          throw new MegabankProtocolError(
            "兆豐信用卡帳單格式已變更，未更新資料。",
          );
        }
        const cardHome = await session.resource(
          "megapmb",
          "/fao/fao01010/home",
          {},
          "fao01010",
          "home",
        );
        if (!Array.isArray(dataAt(cardHome).cardNumbers)) {
          throw new MegabankProtocolError(
            "兆豐信用卡清單格式已變更，未更新資料。",
          );
        }
        const cardNumbers = arrayAt(dataAt(cardHome), "cardNumbers");
        if (!hasCards && cardNumbers.length)
          throw new MegabankProtocolError(
            "兆豐卡片清單有資料，但缺少信用卡總覽。",
          );
        const cardTransactionResponse =
          cardNumbers.length > 0
            ? await session.resource(
                "megapmb",
                "/fao/fao01010/query",
                { cardNo: "0", flag: "0", startDate, endDate },
                "fao01010",
                "query",
              )
            : { rsData: { detailList: [] } };
        // 有卡但查詢期間沒有任何消費時，銀行不帶 detailList：可能回 1120（查無資料），
        // 也可能回 0000 但 rsData 沒有任何清單。兩者都視為 0 筆；帶了其他非空清單才是格式變更。
        const cardTransactionsEmpty = isEmptyCardTransactionResponse(
          cardTransactionResponse,
        );
        const hasDetailList = Array.isArray(
          dataAt(cardTransactionResponse).detailList,
        );
        // 沒有 detailList 卻被視為 0 筆的回應一律留下結構診斷，用來確認銀行的實際空回應。
        if (cardTransactionsEmpty && !hasDetailList) {
          logCardTransactionShape("treated_as_empty", cardTransactionResponse);
        }
        if (!cardTransactionsEmpty && !hasDetailList) {
          logCardTransactionShape("format_changed", cardTransactionResponse);
          throw new MegabankProtocolError(
            "兆豐信用卡消費明細格式已變更，未更新資料。",
          );
        }
        const cardTransactions = cardTransactionsEmpty
          ? { rsData: { detailList: [] } }
          : cardTransactionResponse;
        if (!hasCards) confirmedNoCard();
        return {
          cardOverview,
          cardHome,
          cardNumbers,
          cardBills,
          cardTransactions,
        };
      },
      {
        cardOverview: { rsData: { creditCardBillInfoList: [] } },
        cardHome: { rsData: { cardNumbers: [] } },
        cardNumbers: [],
        cardBills: { rsData: {} },
        cardTransactions: { rsData: { detailList: [] } },
      },
    );
  const depositTransactions: MegabankPayloads["depositTransactions"] = [];
  const queriedAccounts = new Set<string>();
  for (const item of arrayAt(dataAt(deposits), "depositInfoList")) {
    if (!isRecord(item)) continue;
    const accountNo = stringAt(item, "DRACT");
    const currency = stringAt(item, "DRCUR");
    if (!accountNo || currency !== "TWD" || queriedAccounts.has(accountNo))
      continue;
    queriedAccounts.add(accountNo);
    let tsqName = "";
    for (let page = 0; page < MAX_TRANSACTION_PAGES; page += 1) {
      const response = await session.resource(
        "megapmb",
        "/fao/fao01001/query",
        {
          currency,
          accountNo,
          accountTitle: "",
          startDate,
          endDate,
          count: "20",
          isDw: false,
          tsqName,
          isReturn: false,
        },
        "fao01001",
        "query",
      );
      depositTransactions.push({ accountNo, currency, response });
      const next = stringAt(dataAt(response), "tsqName");
      if (!next || next === tsqName) break;
      if (page === MAX_TRANSACTION_PAGES - 1) {
        throw new MegabankProtocolError(
          "兆豐存款交易分頁超過安全上限，未更新資料。",
        );
      }
      tsqName = next;
    }
  }
  let parsed;
  try {
    parsed = parseMegabankData({
      deposits,
      depositTransactions,
      cardOverview,
      cardBills,
      cardHome,
      cardTransactions,
    });
  } catch {
    throw new MegabankProtocolError(
      "兆豐銀行帳務欄位無法完整辨識，未更新資料。",
    );
  }
  if (
    arrayAt(dataAt(deposits), "depositInfoList").length > 0 &&
    parsed.bankAccounts.every((account) => account.accountType === "credit")
  ) {
    throw new MegabankProtocolError("兆豐存款資料無法辨識，未更新資料。");
  }
  if (
    cardNumbers.length > 0 &&
    parsed.bankAccounts.every((account) => account.accountType !== "credit")
  ) {
    throw new MegabankProtocolError("兆豐信用卡資料無法辨識，未更新資料。");
  }
  const loans = await queryItem(
    "loan",
    () => fetchMegabankLoans(session, deposits),
    { bankAccounts: [], bankBalanceSnapshots: [] },
  );
  return {
    records: [],
    ...parsed,
    bankAccounts: [...parsed.bankAccounts, ...loans.bankAccounts],
    bankBalanceSnapshots: [
      ...parsed.bankBalanceSnapshots,
      ...loans.bankBalanceSnapshots,
    ],
    cursor: JSON.stringify({ syncedAt: new Date().toISOString() }),
  };
}

/**
 * 貸款是附加資料：存款總覽明確沒有貸款時不查；「我的貸款」查詢或解析失敗只略過貸款，
 * 不讓存款與信用卡同步失敗（連線錯誤除外）。
 */
async function fetchMegabankLoans(
  session: MegabankSession,
  deposits: JsonRecord,
) {
  const loanInfo = dataAt(deposits).loanInfoList;
  if (Array.isArray(loanInfo) && loanInfo.length === 0) {
    return { bankAccounts: [], bankBalanceSnapshots: [] };
  }
  let loanList: JsonRecord | undefined;
  try {
    loanList = await session.resource(
      "megapmb",
      "/fln/fln01001/home",
      {},
      "fln01001",
      "home",
    );
  } catch (error) {
    if (error instanceof MegabankConnectionError) throw error;
    logLoansSkipped("loan_query_failed");
    return { bankAccounts: [], bankBalanceSnapshots: [] };
  }
  const loans = parseMegabankLoans(deposits, loanList);
  if (loans.issue) logLoansSkipped(loans.issue);
  return loans;
}

/** 只記事件名稱與原因，不含帳號、金額或回應內容。 */
function logLoansSkipped(reason: string) {
  failedItem("loan");
  console.warn(JSON.stringify({ event: "megabank_loans_skipped", reason }));
}

class MegabankSession {
  private accessToken = "";
  private xAuthToken = "";
  private authenticated = false;
  private readonly cookies = new Map<string, string>();
  private deviceCode: string = crypto.randomUUID();
  private deviceUKey: string = crypto.randomUUID();
  private seed: string = crypto.randomUUID();
  private txnToken = String(Date.now());
  private clientNo = String(Date.now());

  constructor(
    private readonly fetcher: Fetcher,
    device?: MegabankDevice,
    private readonly onDiagnostic?: MegabankSessionOptions["onDiagnostic"],
  ) {
    if (device) {
      this.deviceCode = device.deviceCode;
      this.deviceUKey = device.deviceUKey;
      this.seed = device.deviceSeed;
    }
  }

  device(): MegabankDevice {
    return {
      deviceCode: this.deviceCode,
      deviceUKey: this.deviceUKey,
      deviceSeed: this.seed,
    };
  }

  static deserialize(
    serialized: string,
    fetcher: Fetcher,
    onDiagnostic?: MegabankSessionOptions["onDiagnostic"],
  ): MegabankSession {
    let state: SessionState;
    try {
      state = JSON.parse(serialized) as SessionState;
    } catch {
      throw new MegabankVerificationRequiredError(
        "兆豐銀行驗證工作階段已失效，請重新取得驗證碼。",
      );
    }
    if (
      state.version !== 1 ||
      !state.accessToken ||
      !state.deviceCode ||
      !state.deviceUKey ||
      !state.seed ||
      !state.clientNo ||
      !state.cookies ||
      typeof state.cookies !== "object"
    ) {
      throw new MegabankVerificationRequiredError(
        "兆豐銀行驗證工作階段已失效，請重新取得驗證碼。",
      );
    }
    const session = new MegabankSession(fetcher, undefined, onDiagnostic);
    session.authenticated = state.authenticated === true;
    session.accessToken = state.accessToken;
    session.xAuthToken = state.xAuthToken || "";
    session.txnToken = state.txnToken || String(Date.now());
    session.deviceCode = state.deviceCode;
    session.deviceUKey = state.deviceUKey;
    session.seed = state.seed;
    session.clientNo = state.clientNo;
    for (const [name, value] of Object.entries(state.cookies)) {
      if (typeof value === "string") session.cookies.set(name, value);
    }
    return session;
  }

  serialize(): string {
    return JSON.stringify({
      version: 1,
      authenticated: this.authenticated,
      accessToken: this.accessToken,
      xAuthToken: this.xAuthToken,
      cookies: Object.fromEntries(this.cookies),
      deviceCode: this.deviceCode,
      deviceUKey: this.deviceUKey,
      seed: this.seed,
      txnToken: this.txnToken,
      clientNo: this.clientNo,
    } satisfies SessionState);
  }

  async bootstrap(): Promise<void> {
    const oauth = await this.request(
      "/oauth/token",
      new URLSearchParams({
        grant_type: "client_credentials",
        scope: "PUBLIC",
        client_id: application,
        client_secret: clientToken,
      }).toString(),
      true,
    );
    this.accessToken = stringAt(oauth, "access_token");
    if (!this.accessToken)
      throw new MegabankConnectionError("兆豐銀行行動服務初始化失敗。");
    const handshake = await this.request(
      "/main/init",
      JSON.stringify({
        application,
        deviceCode: this.deviceCode,
        deviceManufacturer: "Generic",
        deviceModel: "Desktop",
        devicePlatform: "Android",
        deviceVersion: "16",
        pclientTime: Date.now(),
        randomNumber: "",
        clientPubk: clientPublicKey,
      }),
    );
    if (stringAt(handshake, "statusCode") !== "0000") {
      throw new MegabankConnectionError("兆豐銀行安全連線初始化失敗。");
    }
    await this.resource("ixtein-pmbinit", "/fco/fco00001/initialize", {});
  }

  isAuthenticated(): boolean {
    return this.authenticated;
  }

  async login(
    credentials: Credentials,
    captcha: string,
  ): Promise<{ requiresTwoFactor: boolean; highIpFar: boolean }> {
    const e2ee = await this.resource(
      "prelogin",
      "/fco/fco00001/e2ee",
      {},
      "fco02003",
      "login",
    );
    const data = dataAt(e2ee);
    let cipherToken: JsonRecord;
    try {
      cipherToken = JSON.parse(stringAt(data, "cipherToken")) as JsonRecord;
    } catch {
      throw new MegabankProtocolError("兆豐銀行登入加密參數格式已變更。");
    }
    if (data.isE2EE !== true || !isRecord(cipherToken)) {
      throw new MegabankProtocolError("兆豐銀行登入加密參數不可用。");
    }
    const e2eeData = encryptLogin(credentials, cipherToken);
    const response = await this.resource(
      "prelogin",
      "/fco/fco02003/login",
      {
        memberType: "NB",
        cipherToken: JSON.stringify(cipherToken),
        e2eeData,
        isE2EE: true,
        pxdLength: credentials.password.length,
        isDeviceBinded: false,
        captchaCode: captcha,
      },
      "fco02003",
      "login",
      true,
    );
    const code = safeBankCode(response);
    const loginData = dataAt(response);
    const resultType = stringAt(loginData, "resultType");
    const secondFactorFlag = stringAt(loginData, "secondFactorFlag");
    this.onDiagnostic?.({
      event: "megabank_login_result",
      code,
      resultType: /^(?:[0-9]|1[0-2])$/.test(resultType)
        ? resultType
        : "unknown",
      highIpFar:
        typeof loginData.isHighIpFar === "boolean"
          ? loginData.isHighIpFar
          : null,
      secondFactorFlag:
        secondFactorFlag === "Y" || secondFactorFlag === "N"
          ? secondFactorFlag
          : "unknown",
    });
    if (code === "0113") {
      throw new MegabankCaptchaRejectedError();
    }
    if (code !== "0000") {
      throw new MegabankVerificationRequiredError(
        "兆豐銀行登入未通過，請至官方 App 確認登入資料或驗證要求。",
      );
    }
    this.authenticated = true;
    await this.adapterRequest("resource/login", {});
    // secondFactorFlag 為 Y 仍須雙重驗證；異地旗標交由查詢結果決定是否進入簡訊流程。
    return {
      requiresTwoFactor: stringAt(loginData, "secondFactorFlag") === "Y",
      highIpFar: loginData.isHighIpFar === true,
    };
  }

  async requestVerifyCode(type: "sms"): Promise<string> {
    const response = await this.resource(
      "megapmb",
      "/fco/fco00001/getverifycode",
      { type },
      "fco02003",
      "high-far",
    );
    const checkCode = stringAt(dataAt(response), "checkCode");
    return /^[A-Za-z0-9]{1,12}$/.test(checkCode) ? checkCode : "";
  }

  async validateVerifyCode(code: string): Promise<boolean> {
    const response = await this.resource(
      "megapmb",
      "/fco/fco00001/validatecode",
      { code },
      "fco02003",
      "high-far",
      true,
    );
    const resultCode = safeBankCode(response);
    if (resultCode !== "0000") {
      throw new MegabankVerificationRequiredError(
        `兆豐銀行簡訊驗證失敗（代碼 ${resultCode}），請重新取得圖形驗證碼。`,
      );
    }
    return dataAt(response).success === true;
  }

  async logout(): Promise<void> {
    if (!this.authenticated) return;
    this.authenticated = false;
    try {
      await this.resource(
        "megapmb",
        "/fco/fco02011/logout",
        {},
        undefined,
        undefined,
        true,
      );
    } catch {
      // A failed logout must not replace the sync result or its original error.
    }
  }

  async resource(
    endpoint: string,
    resource: string,
    rqData: JsonRecord,
    pageId?: string,
    pageNo?: string,
    skipCodeCheck = false,
  ): Promise<JsonRecord> {
    const trackingIxd = crypto.randomUUID();
    const payload = {
      ...(pageId ? { pageId } : {}),
      ...(pageNo ? { pageNo } : {}),
      deviceIxd: this.deviceCode,
      deviceUKey: this.deviceUKey,
      trackingIxd,
      txnIxd: "",
      model: "Desktop",
      platform: "Android",
      version: "16",
      network: "wifi",
      appVer: appVersion,
      appDetailVer: detailVersion,
      clientNo: this.clientNo,
      clientTime: String(Date.now()),
      token: this.txnToken,
      locale: "zh_TW",
      fromSys: "0",
      seed: this.seed,
      deviceToken: "",
      rqData,
      clientSysId: "NMB",
      deviceUniqueIxd: this.deviceCode,
      resource,
    };
    const body = JSON.stringify(payload);
    const result = await this.request(
      `/v2/adapters/ibmb/imp-pmb-adapter/resource/${endpoint}`,
      body,
      false,
      {
        checksum: md5(body),
        deviceCode: this.deviceCode,
        "x-track-ixd": trackingIxd,
        ...(this.xAuthToken ? { "x-auth-token": this.xAuthToken } : {}),
      },
    );
    const code = safeBankCode(result);
    const reason = bankServiceReason(result.message ?? result.msg);
    if (reason && code !== "0000" && code !== "1120")
      throw new MegabankConnectionError(`兆豐銀行同步失敗，${reason}。`);
    if (!skipCodeCheck && code !== "0000" && code !== "1120") {
      throw new MegabankProtocolError(
        code === "SYS014"
          ? "兆豐銀行查詢權限不足（代碼 SYS014），請稍後重試或至官方 App 確認登入狀態。"
          : `兆豐銀行查詢失敗（代碼 ${code}）。`,
        code,
        resource,
      );
    }
    return result;
  }

  private adapterRequest(
    path: string,
    payload: JsonRecord,
  ): Promise<JsonRecord> {
    const body = JSON.stringify(payload);
    return this.request(
      `/v2/adapters/ibmb/imp-pmb-adapter/${path}`,
      body,
      false,
      {
        checksum: md5(body),
        deviceCode: this.deviceCode,
        "x-track-ixd": crypto.randomUUID(),
      },
    );
  }

  private async request(
    path: string,
    body: string,
    form = false,
    extraHeaders: Record<string, string> = {},
  ): Promise<JsonRecord> {
    const headers = new Headers({
      Accept: "application/json",
      "Content-Type": form
        ? "application/x-www-form-urlencoded"
        : "application/json",
      ...extraHeaders,
    });
    if (this.accessToken)
      headers.set("Authorization", `Bearer ${this.accessToken}`);
    if (this.cookies.size) {
      headers.set(
        "Cookie",
        [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetcher(ROOT + path, {
        method: "POST",
        headers,
        body,
        signal,
      });
    } catch {
      throw new MegabankConnectionError(
        signal.aborted ? "兆豐銀行連線逾時。" : undefined,
      );
    }
    const setCookies = getSetCookieValues(response.headers);
    for (const line of setCookies) {
      const pair = line.split(";", 1)[0];
      const separator = pair?.indexOf("=") ?? -1;
      if (pair && separator > 0) {
        this.cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
      }
    }
    if (!response.ok) {
      throw new MegabankConnectionError(
        `兆豐銀行同步失敗，${await bankHttpFailure(response)}。`,
      );
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new MegabankProtocolError();
    }
    if (!isRecord(json)) throw new MegabankProtocolError();
    const xAuthToken = response.headers.get("x-auth-token");
    if (xAuthToken) this.xAuthToken = xAuthToken;
    const token = stringAt(json, "token");
    if (token) this.txnToken = token;
    return json;
  }
}

export function encryptLogin(
  credentials: Credentials,
  token: JsonRecord,
): string {
  const keyHex = stringAt(token, "SessionKey");
  const modulus = stringAt(token, "RSAPublicKeyModulus");
  const exponent = stringAt(token, "RSAPublicKeyExponent");
  if (
    !/^[\da-fA-F]+$/.test(keyHex) ||
    ![32, 48].includes(keyHex.length) ||
    !/^[\da-fA-F]+$/.test(modulus) ||
    !/^[\da-fA-F]+$/.test(exponent)
  ) {
    throw new MegabankProtocolError("兆豐銀行登入加密金鑰格式已變更。");
  }
  const key = forge.util.hexToBytes(keyHex);
  const tripleDesKey = key.length === 16 ? key + key.slice(0, 8) : key;
  const padded =
    credentials.password +
    " ".repeat((16 - (credentials.password.length % 16)) % 16);
  const des = forge.cipher.createCipher("3DES-CBC", tripleDesKey);
  des.start({ iv: "\0".repeat(8) });
  des.update(forge.util.createBuffer(padded, "utf8"));
  if (!des.finish()) throw new MegabankProtocolError("兆豐銀行登入加密失敗。");
  const publicKey = forge.pki.setRsaPublicKey(
    new forge.jsbn.BigInteger(modulus, 16),
    new forge.jsbn.BigInteger(exponent, 16),
  );
  const plain =
    `${credentials.userId}|${credentials.account}/` + des.output.getBytes();
  try {
    return forge.util
      .bytesToHex(publicKey.encrypt(plain, "RSAES-PKCS1-V1_5"))
      .replace(/^0+/, "");
  } catch {
    throw new MegabankProtocolError("兆豐銀行登入加密失敗。");
  }
}

function md5(value: string): string {
  return forge.md.md5.create().update(value, "utf8").digest().toHex();
}
function safeBankCode(response: JsonRecord): string {
  const code = stringAt(response, "code");
  return /^[A-Za-z0-9_-]{1,32}$/.test(code) ? code : "unknown";
}
/**
 * 消費查詢沒有可用的 detailList 時，判斷是否為「查詢期間沒有消費」：
 * 代碼 1120，或 rsData 沒有 detailList 且不含任何非空清單。
 * rsData 帶著其他非空清單代表欄位改名，仍應視為格式變更。
 */
function isEmptyCardTransactionResponse(response: JsonRecord): boolean {
  if (safeBankCode(response) === "1120") return true;
  const data = response.rsData;
  if (data === undefined || data === null || data === "") return true;
  if (Array.isArray(data)) return data.length === 0;
  if (!isRecord(data)) return false;
  const list = data.detailList;
  if (Array.isArray(list)) return list.length === 0;
  if (list !== undefined && list !== null && list !== "") return false;
  return !Object.values(data).some(
    (value) => Array.isArray(value) && value.length > 0,
  );
}
/** 只記錄回應的欄位名稱與型別，不含任何欄位值。 */
function logCardTransactionShape(outcome: string, response: JsonRecord): void {
  const data = response.rsData;
  const shape = isRecord(data)
    ? Object.fromEntries(
        Object.entries(data)
          .filter(([key]) => /^[A-Za-z0-9_]{1,40}$/.test(key))
          .slice(0, 30)
          .map(([key, value]) => [
            key,
            Array.isArray(value)
              ? `array(${value.length})`
              : value === null
                ? "null"
                : typeof value,
          ]),
      )
    : Array.isArray(data)
      ? `array(${data.length})`
      : data === null
        ? "null"
        : typeof data;
  console.warn(
    JSON.stringify({
      event: "megabank_card_transactions_shape",
      outcome,
      code: safeBankCode(response),
      shape,
    }),
  );
}
function dataAt(value: unknown): JsonRecord {
  return isRecord(value) && isRecord(value.rsData) ? value.rsData : {};
}
function arrayAt(value: JsonRecord, key: string): unknown[] {
  return Array.isArray(value[key]) ? value[key] : [];
}
function stringAt(value: JsonRecord, key: string): string {
  return typeof value[key] === "string" ? value[key].trim() : "";
}
function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function localDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(date)
    .replaceAll("-", "/");
}
function getSetCookieValues(headers: Headers): string[] {
  const direct = headers.getSetCookie?.();
  if (direct?.length) return direct;
  const combined = headers.get("set-cookie");
  return combined ? combined.split(/,(?=\s*[^;,=\s]+=[^;,]*)/g) : [];
}
