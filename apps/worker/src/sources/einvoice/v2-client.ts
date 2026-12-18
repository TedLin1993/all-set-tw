/**
 * Transport used by the 2026 Taiwan e-invoice app protocol.
 *
 * The app deliberately keeps the middle API payload opaque (ldata) and the
 * invoice API payload signed (einvoiceJwt).  This module contains only the
 * protocol primitives and a small client; it does not log credentials or
 * tokens.  Hosts and app metadata remain overridable so a future app update
 * can be accommodated without changing the connector shape.
 */

export type EInvoiceV2Session = {
  sid: string;
  token: string;
  iv?: string;
  svrCode?: string;
  clientCode?: string;
  loginAppId: string;
  loginLiat: number;
  loginSsMe: string;
  ltoken?: string;
  hkey?: string;
  carrierCode?: string;
  /** Difference between the service `now` and this worker's Unix clock. */
  serverTimeOffset?: number;
};

export type EInvoiceV2Options = {
  middleHost?: string;
  bigHost?: string;
  appVersion?: string;
  appBuild?: number;
  language?: string;
  ccs?: string;
  androidId?: string;
  ptoken?: string;
  loginClientCode?: string;
  loginType?: number;
  osVersion?: string;
  userAgent?: string;
  /** Cancels every request made by this client when the caller aborts it. */
  signal?: AbortSignal;
  /** Per-request deadline. Defaults to 30 seconds. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type EInvoiceV2LoginOptions = EInvoiceV2Options & {
  mobile: string;
  password: string;
  carrierCode?: string;
};

const PROD_MIDDLE_HOST = "https://uia.einvoice.nat.gov.tw";
const PROD_BIG_HOST = "https://upi.einvoice.nat.gov.tw";
const DEFAULT_APP_VERSION = "6.800.2";
const DEFAULT_APP_BUILD = 66;
const DEFAULT_USER_AGENT = "okhttp/5.3.0";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ALPHANUMERIC =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function cryptoApi() {
  const value = globalThis.crypto;
  if (!value?.subtle || !value.getRandomValues) {
    throw new Error("此執行環境缺少 WebCrypto，無法建立新版電子發票登入封包。");
  }
  return value;
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary);
}

function base64Url(bytes: Uint8Array) {
  return base64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function utf8(value: string) {
  return new TextEncoder().encode(value);
}

// TypeScript's DOM lib currently models Uint8Array with ArrayBufferLike while
// WebCrypto's overload still asks for ArrayBuffer. The runtime accepts both;
// keep the conversion in one place for Node and Cloudflare builds.
function cryptoSource(value: Uint8Array) {
  return value as unknown as BufferSource;
}

function swapPairs(value: string) {
  let output = "";
  for (let index = 0; index < value.length; index += 2) {
    output += value[index + 1] ?? "";
    output += value[index] ?? "";
  }
  return output;
}

function randomAlphaNumeric(length: number) {
  const random = new Uint32Array(length);
  cryptoApi().getRandomValues(random);
  return Array.from(
    random,
    (value) => ALPHANUMERIC[value % ALPHANUMERIC.length],
  ).join("");
}

async function sha256(value: string) {
  return new Uint8Array(
    await cryptoApi().subtle.digest("SHA-256", cryptoSource(utf8(value))),
  );
}

async function aesGcmEncrypt(
  plainText: string,
  key: Uint8Array,
  iv: Uint8Array,
) {
  const cryptoKey = await cryptoApi().subtle.importKey(
    "raw",
    cryptoSource(key),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  return new Uint8Array(
    await cryptoApi().subtle.encrypt(
      { name: "AES-GCM", iv: cryptoSource(iv), tagLength: 128 },
      cryptoKey,
      cryptoSource(utf8(plainText)),
    ),
  );
}

async function aesGcmDecrypt(
  cipherText: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
) {
  const cryptoKey = await cryptoApi().subtle.importKey(
    "raw",
    cryptoSource(key),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  return new TextDecoder().decode(
    await cryptoApi().subtle.decrypt(
      { name: "AES-GCM", iv: cryptoSource(iv), tagLength: 128 },
      cryptoKey,
      cryptoSource(cipherText),
    ),
  );
}

type LDataCryptoContext = { key: Uint8Array; iv: Uint8Array };

async function encryptLoginDataWithContext(data: Record<string, unknown>) {
  const json = JSON.stringify(data);
  const a = randomAlphaNumeric(16);
  const b = randomAlphaNumeric(16);
  // oxlint-disable-next-line typescript/no-misused-spread -- seed 片段為英數字串，依協定逐字反轉。
  const seed = `${swapPairs(b)}${swapPairs(a)}${[...a].reverse().join("")}${[...b].reverse().join("")}`;
  const key = await sha256(seed);
  const iv = utf8(`${a.slice(-6)}${b.slice(-6)}`);
  const cipherText = await aesGcmEncrypt(json, key, iv);
  return {
    value: `${a}|${base64(cipherText)}|${b}`,
    context: { key, iv } satisfies LDataCryptoContext,
  };
}

async function decryptLDataCiphertext(
  value: string,
  context: LDataCryptoContext,
) {
  const binary = globalThis.atob(value);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(
    await aesGcmDecrypt(bytes, context.key, context.iv),
  ) as Record<string, unknown>;
}

/** Decrypts the ldata response returned in the middle API payload. */
export async function decryptLoginData(value: string) {
  const parts = value.split("|");
  if (parts.length !== 3 || parts[0].length !== 16 || parts[2].length !== 16) {
    throw new Error("新版電子發票登入回應的 ldata 格式無效。");
  }
  const [a, encoded, b] = parts;
  // oxlint-disable-next-line typescript/no-misused-spread -- seed 片段為英數字串，依協定逐字反轉。
  const seed = `${swapPairs(b)}${swapPairs(a)}${[...a].reverse().join("")}${[...b].reverse().join("")}`;
  const key = await sha256(seed);
  const iv = utf8(`${a.slice(-6)}${b.slice(-6)}`);
  return decryptLDataCiphertext(encoded, { key, iv });
}

function jsonHeaders(options: EInvoiceV2Options) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json; charset=utf-8",
    "User-Agent": options.userAgent ?? DEFAULT_USER_AGENT,
    appver: options.appVersion ?? DEFAULT_APP_VERSION,
    appbn: String(options.appBuild ?? DEFAULT_APP_BUILD),
    platform: "android",
    version: options.appVersion ?? DEFAULT_APP_VERSION,
  };
}

function formHeaders(options: EInvoiceV2Options) {
  return {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
    "User-Agent": options.userAgent ?? DEFAULT_USER_AGENT,
    appver: options.appVersion ?? DEFAULT_APP_VERSION,
    appbn: String(options.appBuild ?? DEFAULT_APP_BUILD),
    platform: "android",
    version: options.appVersion ?? DEFAULT_APP_VERSION,
  };
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unwrapBody(body: unknown) {
  const root = recordValue(body);
  if (!root) return body;
  return root.payload ?? root.data ?? root.result ?? root;
}

async function decodeMiddleBody(body: unknown, context?: LDataCryptoContext) {
  const value = unwrapBody(body);
  if (typeof value !== "string") return value;
  if (context && !value.includes("|")) {
    try {
      return await decryptLDataCiphertext(value, context);
    } catch {
      // Fall through to the compatibility decoder for plain service messages.
    }
  }
  try {
    return await decryptLoginData(value);
  } catch {
    // A few service errors are returned as a plain message string.
    return value;
  }
}

function sessionFromLoginData(
  data: unknown,
  fallback: Partial<EInvoiceV2Session>,
) {
  const value = recordValue(data) ?? {};
  const agree = recordValue(value.agree_ver);
  const serverNow = Number(value.now);
  const serverTimeOffset = Number.isFinite(serverNow)
    ? Math.trunc(serverNow - Date.now() / 1000)
    : fallback.serverTimeOffset;
  const session: EInvoiceV2Session = {
    sid: stringValue(value.sid ?? fallback.sid),
    token: stringValue(value.token ?? fallback.token),
    iv: stringValue(value.iv ?? fallback.iv) || undefined,
    svrCode:
      stringValue(value.svrCode ?? value.svr_code ?? fallback.svrCode) ||
      undefined,
    clientCode:
      stringValue(value.clientCode ?? fallback.clientCode) || undefined,
    loginAppId: stringValue(
      value.appid ?? value.loginAppId ?? fallback.loginAppId,
    ),
    loginLiat: Number(value.liat ?? fallback.loginLiat ?? 0),
    loginSsMe: stringValue(value.ssme ?? value.loginSsMe ?? fallback.loginSsMe),
    ltoken: stringValue(value.ltoken ?? fallback.ltoken) || undefined,
    hkey: stringValue(value.hkey ?? value.skey ?? fallback.hkey) || undefined,
    carrierCode:
      stringValue(
        value.carrier_code ?? value.carrierCode ?? fallback.carrierCode,
      ) || undefined,
    serverTimeOffset,
  };
  if (agree?.eula != null)
    (
      session as EInvoiceV2Session & { agreedEulaVersion?: number }
    ).agreedEulaVersion = Number(agree.eula);
  if (
    !session.sid ||
    !session.token ||
    !session.loginAppId ||
    !session.loginSsMe ||
    !Number.isFinite(session.loginLiat)
  ) {
    throw new Error(
      `新版電子發票登入成功回應缺少必要 session 欄位（回應欄位：${Object.keys(value).join(",") || "無"}）。`,
    );
  }
  return session;
}

export function createInvoiceJwt(
  request: Record<string, unknown>,
  session: Pick<
    EInvoiceV2Session,
    "loginLiat" | "loginAppId" | "loginSsMe" | "carrierCode"
  >,
  now = Math.floor(Date.now() / 1000) - 10,
) {
  const header = { alg: "HS256", typ: "JWT", ver: "1.0" };
  const claims = {
    comms: {
      iat: now,
      exp: now + 40,
      liat: session.loginLiat,
      appid: session.loginAppId,
      barcode: session.carrierCode ?? "",
      keyType: "2",
    },
    reqdata: request,
  };
  const encodedHeader = base64Url(utf8(JSON.stringify(header)));
  const encodedClaims = base64Url(utf8(JSON.stringify(claims)));
  return {
    signingInput: `${encodedHeader}.${encodedClaims}`,
    secret: session.loginSsMe,
  };
}

function correctedInvoiceTimestamp(
  session: Pick<EInvoiceV2Session, "serverTimeOffset">,
) {
  return Math.floor(Date.now() / 1000) + (session.serverTimeOffset ?? 0) - 10;
}

export async function signInvoiceJwt(
  request: Record<string, unknown>,
  session: Pick<
    EInvoiceV2Session,
    "loginLiat" | "loginAppId" | "loginSsMe" | "carrierCode"
  >,
  now?: number,
) {
  const { signingInput, secret } = createInvoiceJwt(request, session, now);
  const key = await cryptoApi().subtle.importKey(
    "raw",
    cryptoSource(utf8(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await cryptoApi().subtle.sign(
      "HMAC",
      key,
      cryptoSource(utf8(signingInput)),
    ),
  );
  return `${signingInput}.${base64Url(signature)}`;
}

export class EInvoiceV2Client {
  private readonly options: Required<
    Pick<EInvoiceV2Options, "middleHost" | "bigHost">
  > &
    EInvoiceV2Options;
  private readonly fetcher: typeof fetch;

  constructor(options: EInvoiceV2Options = {}) {
    this.options = {
      middleHost: options.middleHost ?? PROD_MIDDLE_HOST,
      bigHost: options.bigHost ?? PROD_BIG_HOST,
      ...options,
    };
    // Cloudflare's global fetch is Web-IDL bound; storing the bare function and
    // invoking it as a class member causes an Illegal invocation error.
    this.fetcher = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  async login(params: EInvoiceV2LoginOptions) {
    const androidId = params.androidId ?? "taiwan-fin-hub";
    const ptoken = params.ptoken ?? "";
    const loginClientCode =
      params.loginClientCode ??
      this.options.loginClientCode ??
      randomAlphaNumeric(8);
    const inner = {
      type: params.loginType ?? 0,
      account: params.mobile,
      password: params.password,
      carrier_code: params.carrierCode ?? "",
      ckey: loginClientCode,
      device: {
        os: "a",
        os_version: params.osVersion ?? "15",
        model: "Android",
        pdid: `a:${androidId}`,
        ptoken,
        appver: params.appVersion ?? DEFAULT_APP_VERSION,
        appbn: params.appBuild ?? DEFAULT_APP_BUILD,
        lang: params.language ?? "zh",
        ccs: params.ccs ?? "tw",
      },
      ts: Math.floor(Date.now() / 1000),
      pdid: `a:${androidId}`,
    };
    const encrypted = await encryptLoginDataWithContext(inner);
    const body = await this.middleRequest(
      "/mid/v1/login",
      {
        ldata: encrypted.value,
      },
      params.signal,
    );
    const data = await decodeMiddleBody(body, encrypted.context);
    try {
      return sessionFromLoginData(data, {
        clientCode: loginClientCode,
        carrierCode: params.carrierCode,
      });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}；外層回應形狀：${responseShape(body)}`,
      );
    }
  }

  async queryCarrierInvoices(
    session: EInvoiceV2Session,
    startDate: string,
    endDate: string,
    page = 1,
  ) {
    const request = {
      version: "1.0",
      cardType: "3J0002",
      cardNo: session.carrierCode ?? "",
      action: "carrierInvChk",
      startDate,
      endDate,
      onlyWinningInv: "A",
      page,
    };
    return this.bigRequest(
      "/einvoice/carriers/query-invoices-header",
      await signInvoiceJwt(
        request,
        session,
        correctedInvoiceTimestamp(session),
      ),
    );
  }

  async queryCarrierInvoiceDetail(
    session: EInvoiceV2Session,
    invNum: string,
    invDate: string,
  ) {
    const request = {
      version: "1.0",
      cardType: "3J0002",
      cardNo: session.carrierCode ?? "",
      action: "carrierInvDetail",
      invNum,
      invDate,
    };
    return this.bigRequest(
      "/einvoice/carriers/query-invoices-details",
      await signInvoiceJwt(
        request,
        session,
        correctedInvoiceTimestamp(session),
      ),
    );
  }

  private async middleRequest(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const response = await this.request(`${this.options.middleHost}${path}`, {
      method: "POST",
      headers: jsonHeaders(this.options),
      body: JSON.stringify(body),
      signal,
    });
    return readJsonResponse(response, path);
  }

  private async bigRequest(path: string, jwt: string) {
    const form = new URLSearchParams({ einvoiceJwt: jwt });
    const response = await this.request(`${this.options.bigHost}${path}`, {
      method: "POST",
      headers: formHeaders(this.options),
      body: form.toString(),
    });
    return readJsonResponse(response, path);
  }

  private async request(input: RequestInfo | URL, init: RequestInit) {
    return fetchWithTimeout(this.fetcher, input, init, {
      signal: init.signal ?? this.options.signal,
      timeoutMs: this.options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    });
  }
}

async function fetchWithTimeout(
  fetcher: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit,
  options: { signal?: AbortSignal; timeoutMs: number },
) {
  const controller = new AbortController();
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs));
  let timedOut = false;
  const abortFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abortFromCaller();
  else
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`新版電子發票請求逾時（${timeoutMs}ms）。`));
  }, timeoutMs);

  try {
    return await fetcher(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut) {
      throw new Error(`新版電子發票請求逾時（${timeoutMs}ms）。`, {
        cause: error,
      });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abortFromCaller);
  }
}

// Only fixed diagnostic labels may reach persisted sync errors.
const platformLabels = new Set([
  "系統維護公告",
  "系統維護中",
  "系統維護中，請稍後再試",
  "系統忙碌",
  "服務暫停",
  "暫停服務",
  "服務暫時無法使用",
  "Service Unavailable",
]);

function safePlatformText(value: unknown) {
  const text =
    typeof value === "string" ? value.trim().replace(/[。！]$/, "") : "";
  return platformLabels.has(text) ? text : "";
}

export class EInvoiceResponseError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly credentialsRejected = false,
  ) {
    super(message);
  }
}

function platformMessage(body: unknown) {
  const root = recordValue(body);
  const payload = recordValue(root?.payload);
  const carrier = recordValue(root?.carrierQueryList);
  return (
    carrier?.msg ??
    carrier?.message ??
    root?.message ??
    root?.msg ??
    root?.description ??
    root?.error ??
    payload?.message ??
    payload?.msg ??
    payload?.description ??
    payload?.error ??
    (typeof body === "string" ? body : undefined)
  );
}

export function platformReason(body: unknown) {
  const message = safePlatformText(platformMessage(body));
  return message ? `（平台訊息：${message}）` : "";
}

async function readJsonResponse(response: Response, path: string) {
  const stage = path.endsWith("/login")
    ? "電子發票平台登入"
    : path.endsWith("-header")
      ? "發票清單查詢"
      : "發票明細查詢";
  const prefix = `${stage}（HTTP ${response.status}）`;
  const responseError = (message: string) =>
    new EInvoiceResponseError(message, response.status);
  const text = (await response.text()).trim();
  if (!text) throw responseError(`${prefix}收到空白回應。`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    if (text.startsWith("<")) {
      const title = safePlatformText(
        /<title\b[^>]*>([^<]*)<\/title>/i.exec(text)?.[1],
      );
      throw responseError(
        `${prefix}收到非預期網頁${title ? `（網頁標題：${title}）` : ""}。`,
      );
    }
    throw responseError(`${prefix}收到無法解析的 JSON 回應。`);
  }
  const root = recordValue(body);
  const result = root?.result;
  const code =
    typeof result === "number" ||
    (typeof result === "string" && /^-?\d+$/.test(result))
      ? Number(result)
      : undefined;
  if (
    !response.ok ||
    root?.success === false ||
    (code !== undefined && code !== 0)
  ) {
    let message = platformMessage(body);
    if (!message && typeof root?.payload === "string") {
      message =
        platformMessage(await tryDecryptErrorPayload(root.payload)) ??
        root.payload;
    }
    // Only explicit login rejections can require credentials on a successful HTTP response.
    if (
      response.ok &&
      path.endsWith("/login") &&
      typeof message === "string" &&
      /登入失敗|(?:帳號|密碼)(?:錯誤|不正確|已鎖定)|invalid credentials|unauthori[sz]ed/i.test(
        message,
      )
    ) {
      throw new EInvoiceResponseError(
        `${prefix}登入失敗，請確認帳號與密碼。`,
        response.status,
        true,
      );
    }
    const reason = platformReason(message);
    throw responseError(
      `${prefix}回應錯誤${code ? `（代碼 ${code}）` : ""}${reason}。`,
    );
  }
  if (!path.endsWith("/login")) {
    const carrier = recordValue(root?.carrierQueryList);
    for (const data of [root, carrier]) {
      const status = data?.code;
      if (status == null || status === "200" || status === 200) continue;
      const label =
        (typeof status === "string" || typeof status === "number") &&
        /^-?\d{1,6}$/.test(String(status))
          ? `（代碼 ${status}）`
          : "";
      throw responseError(`${prefix}回應錯誤${label}${platformReason(data)}。`);
    }
  }
  return body;
}

async function tryDecryptErrorPayload(value: string) {
  try {
    return await decryptLoginData(value);
  } catch {
    return undefined;
  }
}

function responseShape(body: unknown) {
  const root = recordValue(body);
  if (!root) return typeof body;
  const payload = root.payload;
  return `keys=${Object.keys(root).join(",") || "無"}, payload=${typeof payload}${typeof payload === "string" ? `(${payload.length} chars)` : ""}`;
}
