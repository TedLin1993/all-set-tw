export type SinotradeHolding = {
  symbol: string;
  name: string;
  quantity: number;
  marketValue: number;
  costBasis?: number;
  unrealizedPnl?: number;
  currency: "TWD" | "USD";
  market: "TW" | "US";
  positionType?: string;
};

/**
 * `Equity/UnRealPrtlos` 的請求內容，與官方頁面送出的欄位一致：`ttype` 必須是 `A`（全部），
 * 空字串會被官方以 400（fieldsError）拒絕。
 */
export function taiwanUnrealizedRequestBody(
  account: { brokerNo: string; brokerAccount: string },
  token: string,
) {
  return {
    action: "",
    bhno: account.brokerNo,
    cseq: account.brokerAccount,
    ctype: "A",
    stock: " ",
    ttype: "A",
    token,
  };
}

/** 純協定資料不完整或驗證失敗時使用固定訊息，避免把外部回應內容寫入錯誤。 */
export class SinotradeProtocolError extends Error {
  constructor(subject: string, reason: string) {
    super(`永豐證券：${subject}${reason}`);
    this.name = "SinotradeProtocolError";
  }
}

/** 官方暫停服務時的固定訊息；不帶官方訊息原文。 */
export class SinotradeServiceSuspendedError extends Error {
  constructor(
    message = "永豐證券官方暫停服務中（例如配合證交所市場實況模擬測試），請稍後再試。",
  ) {
    super(message);
    this.name = "SinotradeServiceSuspendedError";
  }
}

type SinotradeRecord = Record<string, unknown>;

function isRecord(value: unknown): value is SinotradeRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SERVICE_SUSPENDED_MESSAGE = /暫停服務|系統維護|維護中/;

/** 官方 API 回應或登入頁錯誤視窗是否屬於暫停服務／系統維護。 */
export function isSinotradeServiceSuspendedMessage(
  message: string | undefined,
): boolean {
  return typeof message === "string" && SERVICE_SUSPENDED_MESSAGE.test(message);
}

/**
 * 官方暫停服務（例如配合證交所市場實況模擬測試）時，新理財網 API 對所有請求回 HTTP 405，
 * 內容為 `{ success: "False", errorType: "AccessError", result: { msg: "…暫停服務。" } }`。
 */
export function isSinotradeServiceSuspended(payload: unknown): boolean {
  if (
    !isRecord(payload) ||
    payload.success !== "False" ||
    payload.errorType !== "AccessError" ||
    !isRecord(payload.result)
  )
    return false;
  const message = payload.result.msg;
  return (
    typeof message === "string" && isSinotradeServiceSuspendedMessage(message)
  );
}

class InvalidResponse extends Error {}

function protocolError(reason = "回應格式錯誤", detail?: string): never {
  throw new InvalidResponse(
    detail ? `${reason}（診斷資訊：${detail}）` : reason,
  );
}

// 共用欄位驗證只提供固定原因，由解析入口補上查詢項目。
function parseWithContext<T>(subject: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof InvalidResponse)) throw error;
    throw new SinotradeProtocolError(subject, error.message);
  }
}

// 路徑及預期格式由解析器指定。外部資料只描述型別，不序列化值或物件鍵名。
function invalidField(path: string, expected: string, value: unknown): never {
  const actual =
    value === undefined
      ? "缺少欄位"
      : value === null
        ? "null"
        : Array.isArray(value)
          ? "array"
          : typeof value === "string" && !value.trim()
            ? "空字串"
            : typeof value;
  protocolError("回應格式錯誤", `${path}，預期 ${expected}，實際 ${actual}`);
}

function responseResult(payload: unknown, success: "True" | true) {
  if (!isRecord(payload)) invalidField("response", "object", payload);
  if (payload.success === (success === true ? false : "False"))
    protocolError("查詢未成功", "success 回報失敗");
  if (payload.success !== success)
    invalidField("success", JSON.stringify(success), payload.success);
  if (success === true && typeof payload.message !== "string")
    invalidField("message", "string", payload.message);
  if (!isRecord(payload.result))
    invalidField("result", "object", payload.result);
  return payload.result;
}

function checkAmount(value: number, path: string, minimum: "> 0" | "≥ 0") {
  if (minimum === "> 0" ? value <= 0 : value < 0)
    protocolError("數值不符預期", `${path}，預期 ${minimum}`);
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const normalized = value.trim().replace(/,/g, "");
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) {
      const parsed = Number(normalized);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  invalidField(path, "number 或數字字串", value);
}

function fieldsOf(record: SinotradeRecord, path: string) {
  function string(field: string) {
    const value = record[field];
    if (typeof value !== "string")
      invalidField(`${path}.${field}`, "string", value);
    return value;
  }
  return {
    string,
    text(field: string) {
      const value = string(field).trim();
      if (!value) invalidField(`${path}.${field}`, "非空字串", value);
      return value;
    },
    number(field: string, minimum?: "> 0" | "≥ 0") {
      const value = finiteNumber(record[field], `${path}.${field}`);
      if (minimum) checkAmount(value, `${path}.${field}`, minimum);
      return value;
    },
    boolean(field: string) {
      const value = record[field];
      if (typeof value !== "boolean")
        invalidField(`${path}.${field}`, "boolean", value);
      return value;
    },
  };
}

function isEmptyText(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "")
  );
}

function isTaiwanAggregateRow(row: SinotradeRecord): boolean {
  if (!isEmptyText(row.stock)) return false;
  if (isEmptyText(row.stocknm)) return true;
  return typeof row.stocknm === "string" && row.stocknm.trim() === "合計";
}

/**
 * 解析新理財網 `Equity/UnRealPrtlos` 的台股回應。
 * 前端把最後一列當成合計列，因此只接受可辨識的末列合計，避免把缺資料當成空庫存。
 */
export function parseTaiwanUnrealizedResponse(
  payload: unknown,
): SinotradeHolding[] {
  return parseWithContext("台股持倉", () =>
    readTaiwanUnrealizedResponse(payload),
  );
}

function readTaiwanUnrealizedResponse(payload: unknown): SinotradeHolding[] {
  const result = responseResult(payload, "True");
  // 帳戶沒有任何台股持倉（例如股票已搬到同券商另一個分公司）時，官方回
  // `{ success: "True", result: { msg: "查無資料" } }`。只接受這個完全吻合的形狀，
  // 其他缺 unreal_sums 的回應仍視為格式錯誤，避免把缺資料當成空庫存。
  const resultKeys = Object.keys(result);
  if (
    resultKeys.length === 1 &&
    resultKeys[0] === "msg" &&
    typeof result.msg === "string" &&
    result.msg === "查無資料"
  )
    return [];
  const unrealSums = result.unreal_sums;
  if (!isRecord(unrealSums))
    invalidField("result.unreal_sums", "object", unrealSums);
  if (!Array.isArray(unrealSums.unreal_sum))
    invalidField(
      "result.unreal_sums.unreal_sum",
      "array",
      unrealSums.unreal_sum,
    );

  const rows = unrealSums.unreal_sum as unknown[];
  if (rows.length === 0) return [];

  const total = rows[rows.length - 1];
  if (!isRecord(total) || !isTaiwanAggregateRow(total))
    protocolError("回應格式錯誤", "unreal_sum 末列不是合計列");

  const positionRows = rows.slice(0, -1);
  if (positionRows.some((row) => isRecord(row) && isTaiwanAggregateRow(row))) {
    protocolError("回應格式錯誤", "unreal_sum 明細中出現合計列");
  }

  return positionRows.map((row) => {
    if (!isRecord(row))
      invalidField("result.unreal_sums.unreal_sum[]", "object", row);
    const fields = fieldsOf(row, "result.unreal_sums.unreal_sum[]");
    const positionType = fields.text("ttypename");
    // `nowamt` 的負債／融資口徑尚未納入 portable contract，第一版只允許現股。
    if (positionType !== "現股")
      protocolError(
        "包含尚未支援的庫存類型，目前僅支援現股",
        `unreal_sum[].ttypename=${positionType === "融資" || positionType === "融券" ? positionType : "未公開"}，預期 現股`,
      );
    return {
      symbol: fields.text("stock"),
      name: fields.text("stocknm"),
      quantity: fields.number("real_qty"),
      // 官方頁面「現值」欄位直接使用 nowamt；它可能已含預估費用／稅費口徑。
      marketValue: fields.number("nowamt"),
      costBasis: fields.number("cost"),
      unrealizedPnl: fields.number("unreal"),
      currency: "TWD",
      market: "TW",
      positionType,
    };
  });
}

function findJsonArrayEnd(source: string, start: number): number {
  if (source[start] !== "[")
    protocolError("回應格式錯誤", "assetDatas 預期為有效的 JSON 陣列");

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === "[" || character === "{") {
      stack.push(character);
    } else if (character === "]" || character === "}") {
      const opening = stack.pop();
      if (
        (character === "]" && opening !== "[") ||
        (character === "}" && opening !== "{")
      ) {
        protocolError("回應格式錯誤", "assetDatas 預期為有效的 JSON 陣列");
      }
      if (stack.length === 0) return index + 1;
    }
  }

  protocolError("回應格式錯誤", "assetDatas 預期為有效的 JSON 陣列");
}

function extractSavingsAssetDatas(html: string): unknown[] {
  const candidates: unknown[][] = [];
  for (const scriptMatch of html.matchAll(
    /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi,
  )) {
    const script = scriptMatch[1];
    for (const assetMatch of script.matchAll(/\bassetDatas\s*:\s*/g)) {
      const assetStart = (assetMatch.index ?? -1) + assetMatch[0].length;
      const assetEnd = findJsonArrayEnd(script, assetStart);
      if (!/^\s*,\s*actype\s*:/.test(script.slice(assetEnd))) {
        protocolError("回應格式錯誤", "assetDatas 後缺少 actype");
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(script.slice(assetStart, assetEnd));
      } catch {
        protocolError("回應格式錯誤", "assetDatas 預期為有效的 JSON 陣列");
      }
      if (!Array.isArray(parsed))
        protocolError("回應格式錯誤", "assetDatas 預期為有效的 JSON 陣列");
      candidates.push(parsed as unknown[]);
    }
  }

  if (candidates.length !== 1)
    protocolError(
      "回應格式錯誤",
      candidates.length ? "出現多組 assetDatas" : "找不到 assetDatas",
    );
  return candidates[0];
}

function savingsAssetTypes(
  value: unknown,
  market: "TW" | "US",
): string[] | null {
  if (market === "US") {
    if (value !== null) invalidField("assetDatas[].AssetType", "null", value);
    return null;
  }
  // The page's category filter values: 0 is 現股, 1 is 融資, 2 is 融券.
  if (!Array.isArray(value) || value.length === 0)
    invalidField("assetDatas[].AssetType", "非空陣列", value);
  const unsupported = value.findIndex((item) => item !== "0");
  if (unsupported !== -1) {
    const code = value[unsupported];
    protocolError(
      "包含尚未支援的庫存類型，目前僅支援現股",
      `assetDatas[].AssetType[]=${code === "1" || code === "2" ? code : "未公開"}，預期 0`,
    );
  }
  return ["現股"];
}

export function parseSavingsAssetHtml(
  html: string,
  context: { market: "TW" | "US"; currency: "TWD" | "USD" },
): SinotradeHolding[] {
  return parseWithContext(
    context?.market === "TW" ? "豐存台股持倉" : "豐存美股持倉",
    () => readSavingsAssetHtml(html, context),
  );
}

function readSavingsAssetHtml(
  html: string,
  context: { market: "TW" | "US"; currency: "TWD" | "USD" },
): SinotradeHolding[] {
  if (typeof html !== "string") invalidField("html", "string", html);
  if (
    !context ||
    !(
      (context.market === "TW" && context.currency === "TWD") ||
      (context.market === "US" && context.currency === "USD")
    )
  ) {
    protocolError();
  }

  const rows = extractSavingsAssetDatas(html);
  return rows.map((row) => {
    if (!isRecord(row)) invalidField("assetDatas[]", "object", row);
    const fields = fieldsOf(row, "assetDatas[]");
    const assetTypes = savingsAssetTypes(row.AssetType, context.market);
    // These fields are present in the Vue model and guard against parsing a different page.
    fields.boolean("AgreedUnit");
    if (fields.boolean("NeedReCalculate"))
      protocolError(
        "需要重新計算，請稍後再試",
        "assetDatas[].NeedReCalculate 為 true",
      );
    if (
      row.AlreadyOpenDividendReinvest !== undefined &&
      typeof row.AlreadyOpenDividendReinvest !== "boolean"
    ) {
      invalidField(
        "assetDatas[] 的股息再投入開通旗標",
        "boolean",
        row.AlreadyOpenDividendReinvest,
      );
    }

    return {
      symbol: fields.text("StockNum"),
      name: fields.text("StockName"),
      quantity: fields.number("InStock"),
      marketValue: fields.number("StockValue"),
      costBasis: fields.number("Cost"),
      unrealizedPnl: fields.number("ProfitAndLoss"),
      currency: context.currency,
      market: context.market,
      positionType:
        assetTypes && assetTypes.length > 0 ? assetTypes.join(",") : undefined,
    };
  });
}

function foreignCurrency(value: unknown): "TWD" | "USD" {
  if (typeof value !== "string")
    invalidField("result.data[].curr", "string", value);
  const currency = value.trim().toUpperCase();
  if (currency !== "TWD" && currency !== "USD")
    invalidField("result.data[].curr", "TWD 或 USD", value);
  return currency;
}

/**
 * 解析 Divo `assets/querySubBrokerageUnrealizedPrtLos` 回應。
 * 非空欄位依官方海外庫存表的 `last_inv`、`amount_{curr}`、`cost_{curr}`、`pl_{curr}`。
 */
export function parseForeignUnrealizedResponse(
  payload: unknown,
): SinotradeHolding[] {
  return parseWithContext("美股持倉", () =>
    readForeignUnrealizedResponse(payload),
  );
}

function readForeignUnrealizedResponse(payload: unknown): SinotradeHolding[] {
  const result = responseResult(payload, true);
  if (fieldsOf(result, "result").string("market").trim() !== "US")
    invalidField("result.market", "US", result.market);
  if (!Array.isArray(result.data))
    invalidField("result.data", "array", result.data);
  if (!Array.isArray(result.sum_data))
    invalidField("result.sum_data", "array", result.sum_data);

  const status = result.status;
  if (!isRecord(status)) invalidField("result.status", "object", status);
  if (status.success === false)
    protocolError("查詢未成功", "result.status.success 回報失敗");
  if (status.success !== true)
    invalidField("result.status.success", "true", status.success);
  const statusFields = fieldsOf(status, "result.status");
  statusFields.string("message");
  statusFields.string("source");

  return (result.data as unknown[]).map((row) => {
    if (!isRecord(row)) invalidField("result.data[]", "object", row);
    const fields = fieldsOf(row, "result.data[]");
    if (fields.string("market").trim() !== "US")
      invalidField("result.data[].market", "US", row.market);

    const currency = foreignCurrency(row.curr);
    const suffix = currency.toLowerCase();
    // Validate the public table's common fields even though the portable contract keeps only the essentials.
    fields.number("ave_cost");
    fields.number("cost");
    fields.number("amount");
    fields.number("pl");
    fields.number("roi");

    return {
      symbol: fields.text("symbol"),
      name: fields.text("name"),
      quantity: fields.number("last_inv"),
      marketValue: fields.number(`amount_${suffix}`),
      costBasis: fields.number(`cost_${suffix}`),
      unrealizedPnl: fields.number(`pl_${suffix}`),
      currency,
      market: "US",
    };
  });
}

/** 對帳單與豐存股成交紀錄正規化後的一筆交易。 */
export type SinotradeTrade = {
  /** 同一帳戶內的穩定識別：日期、標的、買賣、數量、價格；完全相同的列依出現順序補序號。 */
  key: string;
  symbol: string;
  name: string;
  /** YYYY-MM-DD。 */
  tradeDate: string;
  side: "B" | "S";
  quantity: number;
  price: number;
  /** 帶正負號的淨收付金額：買進為負、賣出為正，已含手續費與交易稅。 */
  amount: number;
  currency: "TWD" | "USD";
  market: "TW" | "US";
  fee: number;
  tax?: number;
  orderNo?: string;
  inventoryType?: string;
  /** 官方「已實現」損益（已扣費稅）；買進、尚未結算或官方沒有完整成本時留空。 */
  realizedPnl?: number;
  /** 官方記錄的賣出對應買進成本；沒有買進紀錄的持股（例如 ETF 募集取得）為 0 或負值。 */
  realizedCost?: number;
};

/**
 * 對帳單只提供近五年：從五年前的明天起算，避免被官方以超出範圍拒絕。
 * today 與回傳的 start／end 分別是 YYYY-MM-DD 與 YYYYMMDD。
 */
export function statementDateRange(today: string) {
  const [year, month, day] = today.split("-").map(Number);
  const start = new Date(Date.UTC(year! - 5, month! - 1, day! + 1));
  const compact = (value: string) => value.replaceAll("-", "");
  return {
    start: compact(start.toISOString().slice(0, 10)),
    end: compact(today),
  };
}

/** `Equity/ReconciliationStatement` 的請求內容，與官方「交易紀錄 → 對帳單」送出的欄位一致。 */
export function taiwanStatementRequestBody(
  account: { brokerNo: string; brokerAccount: string },
  token: string,
  range: { start: string; end: string },
) {
  return {
    account: account.brokerAccount,
    broker_id: account.brokerNo,
    bs: "",
    currency: "",
    end_date: range.end,
    start_date: range.start,
    stock_id: "",
    token,
    ttype: "",
  };
}

function calendarDate(
  value: string,
  separator: "" | "/",
  path: string,
): string {
  const pattern =
    separator === ""
      ? /^(\d{4})(\d{2})(\d{2})$/
      : /^(\d{4})\/(\d{2})\/(\d{2})$/;
  const match = pattern.exec(value.trim());
  if (!match) invalidField(path, separator ? "YYYY/MM/DD" : "YYYYMMDD", value);
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  )
    invalidField(path, "有效日期", value);
  return `${year}-${month}-${day}`;
}

/** 完全相同的列（同日、同標的、同價量）依出現順序補序號，讓重複成交不互相覆蓋。 */
function uniqueTradeKeys<T extends { key: string }>(trades: T[]): T[] {
  const seen = new Map<string, number>();
  return trades.map((trade) => {
    const count = (seen.get(trade.key) ?? 0) + 1;
    seen.set(trade.key, count);
    return count === 1 ? trade : { ...trade, key: `${trade.key}#${count}` };
  });
}

const sumOf = (values: number[]) =>
  Math.round(values.reduce((total, value) => total + value, 0) * 100) / 100;

/**
 * 解析新理財網 `Equity/ReconciliationStatement` 的台股對帳單。
 * `ttype` 1 是現股；其他交易別（融資、融券等）語意未確認，不猜測。
 * 官方的三個總計必須等於逐筆加總，避免把被截斷的回應當成完整紀錄。
 */
export function parseTaiwanStatementResponse(
  payload: unknown,
): SinotradeTrade[] {
  return parseWithContext("台股交易明細", () =>
    readTaiwanStatementResponse(payload),
  );
}

function readTaiwanStatementResponse(payload: unknown): SinotradeTrade[] {
  const result = responseResult(payload, "True");
  // 區間內沒有成交時，同一系列的 API 以「查無資料」回覆。
  if (result.data === undefined && result.msg === "查無資料") return [];
  if (!Array.isArray(result.data))
    invalidField("result.data", "array", result.data);

  const rows = (result.data as unknown[]).map((row) => {
    if (!isRecord(row)) invalidField("result.data[]", "object", row);
    const fields = fieldsOf(row, "result.data[]");
    const rawSide = fields.string("bs");
    if (rawSide !== "B" && rawSide !== "S")
      protocolError("的買賣別無法辨識", "result.data[].bs，預期 B 或 S");
    const side: "B" | "S" = rawSide === "B" ? "B" : "S";
    // ttype 1 是一般現股；Z 是官方對帳單中的另一種現股交易別（樣本為零股／盤後定價），
    // 官方合計也含這些列；融資、融券等其他交易別仍不猜測。
    const tradeType = fields.string("ttype");
    if (tradeType !== "1" && tradeType !== "Z")
      protocolError(
        "包含尚未支援的交易類型",
        `result.data[].ttype=${tradeType === "2" ? "2" : "未公開"}，預期 1 或 Z`,
      );
    if (fields.string("currency").trim() !== "TWD")
      invalidField("result.data[].currency", "TWD", row.currency);
    const quantity = fields.number("qty", "> 0");
    const price = fields.number("price", "> 0");
    const amount = fields.number("amt", "> 0");
    const fee = fields.number("fee", "≥ 0");
    const tax = fields.number("tax", "≥ 0");
    const payable = fields.number("payable", "≥ 0");
    const receivable = fields.number("receivable", "≥ 0");
    // 買進只有應付、賣出只有應收；兩邊都有或都沒有就是無法解讀。
    if (
      side === "B"
        ? payable <= 0 || receivable !== 0
        : receivable <= 0 || payable !== 0
    )
      protocolError(
        "的買賣別與應收付金額不符",
        "result.data[].bs 與 payable、receivable 不符",
      );
    const symbol = fields.text("stock");
    const tradeDate = calendarDate(
      fields.string("tdate"),
      "",
      "result.data[].tdate",
    );
    const orderNo = fields.text("ord_no");
    const name =
      typeof row.name_zh === "string" && row.name_zh.trim()
        ? row.name_zh.trim()
        : symbol;
    return {
      key: [tradeDate, orderNo, side, symbol, quantity, price].join(":"),
      symbol,
      name,
      tradeDate,
      side,
      quantity,
      price,
      amount: side === "B" ? -payable : receivable,
      currency: "TWD" as const,
      market: "TW" as const,
      fee,
      tax,
      orderNo,
      gross: amount,
      payable,
      receivable,
    };
  });

  const totals = fieldsOf(result, "result");
  for (const [key, field] of [
    ["gross", "amt"],
    ["payable", "payable"],
    ["receivable", "receivable"],
  ] as const) {
    if (
      sumOf(rows.map((row) => row[key])) !==
      sumOf([totals.number(`${field}_sum`)])
    )
      protocolError(
        "合計金額與逐筆加總不符",
        `result.data[].${field} 加總與 result.${field}_sum 不符`,
      );
  }

  return uniqueTradeKeys(
    rows.map(
      ({
        gross: _gross,
        payable: _payable,
        receivable: _receivable,
        ...trade
      }) => trade,
    ),
  );
}

/** 豐存股「成交」頁的表格：由頁面內的 DOM 取出的欄位標題與每列儲存格文字。 */
export type SavingsTransactionTable = { headers: string[]; rows: string[][] };

/** 官方「庫存損益 → 已實現」單次查詢的區間上限是 12 個月；保守取 350 天。 */
const REALIZED_WINDOW_DAYS = 350;

/**
 * 把賣出日期切成官方可接受的查詢區間，只涵蓋有賣出的日期，沒有賣出時不需查詢。
 * 輸入為 YYYY-MM-DD，回傳的 start／end 為 YYYYMMDD。
 */
export function realizedDateWindows(sellDates: string[]) {
  const days = [...new Set(sellDates)].sort();
  const compact = (value: string) => value.replaceAll("-", "");
  const windows: Array<{ start: string; end: string }> = [];
  let start: string | undefined;
  let end = "";
  for (const day of days) {
    if (
      start !== undefined &&
      Date.parse(day) - Date.parse(start) <= REALIZED_WINDOW_DAYS * 86_400_000
    ) {
      end = day;
      continue;
    }
    if (start !== undefined)
      windows.push({ start: compact(start), end: compact(end) });
    start = day;
    end = day;
  }
  if (start !== undefined)
    windows.push({ start: compact(start), end: compact(end) });
  return windows;
}

/** `Equity/RealPrtlosSum` 的請求內容，與官方「庫存損益 → 已實現」送出的欄位一致。 */
export function taiwanRealizedRequestBody(
  account: { brokerNo: string; brokerAccount: string },
  token: string,
  range: { start: string; end: string },
) {
  return {
    action: "0",
    bdate: range.start,
    bhno: account.brokerNo,
    cseq: account.brokerAccount,
    ctype: "A",
    edate: range.end,
    stock: "",
    token,
    ttype: "A",
  };
}

/** 官方「已實現」的一筆賣出；cost 是官方記錄的買進成本，profit 等於 proceeds 減 cost。 */
export type SinotradeRealizedRow = {
  tradeDate: string;
  orderNo: string;
  symbol: string;
  quantity: number;
  price: number;
  proceeds: number;
  cost: number;
  profit: number;
};

/**
 * 解析新理財網 `Equity/RealPrtlosSum`。`ttype` 0 是現股，其他交易別語意未確認，不猜測；
 * 每列必須滿足 profit = scost - bcost，且官方的合計列必須等於逐列加總。
 */
export function parseTaiwanRealizedResponse(
  payload: unknown,
): SinotradeRealizedRow[] {
  return parseWithContext("台股已實現損益", () =>
    readTaiwanRealizedResponse(payload),
  );
}

function readTaiwanRealizedResponse(payload: unknown): SinotradeRealizedRow[] {
  const result = responseResult(payload, "True");
  if (result.profit_sums === undefined && result.msg === "查無資料") return [];
  if (!isRecord(result.profit_sums))
    invalidField("result.profit_sums", "object", result.profit_sums);
  const entries = result.profit_sums.profit_sum;
  if (!Array.isArray(entries) || entries.length < 2)
    invalidField(
      "result.profit_sums.profit_sum",
      "包含明細與合計列的陣列",
      entries,
    );

  const total = entries[entries.length - 1];
  if (!isRecord(total) || total.no !== "合計")
    protocolError("回應格式錯誤", "profit_sum 末列 no 應為合計");
  const rows = (entries.slice(0, -1) as unknown[]).map(
    (row): SinotradeRealizedRow => {
      if (!isRecord(row))
        invalidField("result.profit_sums.profit_sum[]", "object", row);
      const fields = fieldsOf(row, "result.profit_sums.profit_sum[]");
      const tradeType = fields.string("ttype");
      if (tradeType !== "0")
        protocolError(
          "包含尚未支援的交易類型",
          `profit_sum[].ttype=${tradeType === "2" ? "2" : "未公開"}，預期 0`,
        );
      if (fields.string("currency").trim() !== "NTD")
        invalidField(
          "result.profit_sums.profit_sum[].currency",
          "NTD",
          row.currency,
        );
      const quantity = fields.number("cqty", "> 0");
      const price = fields.number("price", "> 0");
      const proceeds = fields.number("scost", "> 0");
      const cost = fields.number("bcost");
      const profit = fields.number("profit");
      if (sumOf([proceeds - cost]) !== sumOf([profit]))
        protocolError(
          "與賣出收入扣除成本後的金額不符",
          "profit_sum[].profit ≠ scost − bcost",
        );
      return {
        tradeDate: calendarDate(
          fields.string("tdate"),
          "",
          "result.profit_sums.profit_sum[].tdate",
        ),
        orderNo: fields.text("dseq"),
        symbol: fields.text("stock"),
        quantity,
        price,
        proceeds,
        cost,
        profit,
      };
    },
  );
  const totals = fieldsOf(total, "result.profit_sums.profit_sum[合計]");
  for (const [key, field] of [
    ["quantity", "cqty"],
    ["proceeds", "scost"],
    ["cost", "bcost"],
    ["profit", "profit"],
  ] as const) {
    if (sumOf(rows.map((row) => row[key])) !== sumOf([totals.number(field)]))
      protocolError(
        key === "quantity"
          ? "合計數量與逐筆加總不符"
          : "合計金額與逐筆加總不符",
        `profit_sum[].${field} 加總與合計列不符`,
      );
  }
  return rows;
}

const realizedKey = (row: {
  tradeDate: string;
  orderNo?: string;
  symbol: string;
  price: number;
}) => [row.tradeDate, row.orderNo, row.symbol, row.price].join(":");

/**
 * 以日期、委託單號、標的與成交價把官方已實現損益對到對帳單的賣出，並確認數量與淨收入一致；
 * 對不上時視為無法解讀，不猜測。官方的買進成本不是正數（沒有買進紀錄的持股，例如 ETF 募集取得）
 * 時，profit 只是賣出收入，不是真正損益，所以不採用。
 * 同一委託單同價有多筆賣出時無法分配損益，一律留空。
 */
export function applyRealizedPnl(
  trades: SinotradeTrade[],
  rows: SinotradeRealizedRow[],
): SinotradeTrade[] {
  const groups = new Map<string, SinotradeRealizedRow[]>();
  for (const row of rows) {
    const key = realizedKey(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const sellCounts = new Map<string, number>();
  for (const trade of trades)
    if (trade.side === "S")
      sellCounts.set(
        realizedKey(trade),
        (sellCounts.get(realizedKey(trade)) ?? 0) + 1,
      );
  if ([...groups.keys()].some((key) => !sellCounts.has(key)))
    throw new SinotradeProtocolError(
      "台股已實現損益",
      "無法對應到對帳單的賣出紀錄",
    );

  return trades.map((trade) => {
    if (trade.side !== "S") return trade;
    const key = realizedKey(trade);
    const group = groups.get(key);
    if (!group || sellCounts.get(key) !== 1) return trade;
    if (sumOf(group.map((row) => row.quantity)) !== trade.quantity)
      throw new SinotradeProtocolError(
        "台股已實現損益",
        "的賣出數量與對帳單不符（診斷資訊：cqty 加總與 qty 不符）",
      );
    if (sumOf(group.map((row) => row.proceeds)) !== sumOf([trade.amount]))
      throw new SinotradeProtocolError(
        "台股已實現損益",
        "的賣出淨收入與對帳單不符（診斷資訊：scost 加總與 receivable 不符）",
      );
    const cost = sumOf(group.map((row) => row.cost));
    return {
      ...trade,
      realizedCost: cost,
      ...(cost > 0
        ? { realizedPnl: sumOf(group.map((row) => row.profit)) }
        : {}),
    };
  });
}

const SAVINGS_TRANSACTION_HEADERS: Array<[number, string]> = [
  [0, "成交日"],
  [1, "股票名稱"],
  [3, "成交股"],
  [4, "成交均價"],
  [5, "手續費"],
  [6, "投入成本"],
];

/**
 * 解析豐存股「成交」頁。此頁只呈現買進（成交股、均價、手續費、含手續費的投入成本），
 * 賣出的呈現方式尚未確認，所以數量或金額不是正數的列直接視為無法解讀，不猜測。
 * 沒有成交時頁面沒有成交表格，由呼叫端先確認頁面本身可辨識後傳入 null。
 */
export function parseSavingsTransactionTable(
  table: SavingsTransactionTable | null,
  context: { market: "TW" | "US"; currency: "TWD" | "USD" },
): SinotradeTrade[] {
  return parseWithContext(
    context.market === "TW" ? "豐存台股成交紀錄" : "豐存美股成交紀錄",
    () => readSavingsTransactionTable(table, context),
  );
}

function readSavingsTransactionTable(
  table: SavingsTransactionTable | null,
  context: { market: "TW" | "US"; currency: "TWD" | "USD" },
): SinotradeTrade[] {
  if (!(
    (context.market === "TW" && context.currency === "TWD") ||
    (context.market === "US" && context.currency === "USD")
  ))
    protocolError();
  if (table === null) return [];
  if (
    table.headers.length !== 10 ||
    SAVINGS_TRANSACTION_HEADERS.some(
      ([index, label]) => table.headers[index] !== label,
    )
  )
    protocolError("回應格式錯誤", "成交表格的標題或欄位順序不符");

  const trades = table.rows.map((cells) => {
    if (cells.length !== 10)
      protocolError("回應格式錯誤", "成交明細預期為 10 欄");
    const tradeDate = calendarDate(cells[0]!, "/", "rows[].成交日");
    const [symbol] = cells[1]!.trim().split(/\s+/);
    const name = cells[2]!.trim();
    // 代碼與名稱欄位必須互相吻合，欄位錯位時不會被誤認。
    if (!symbol || !name || cells[1]!.trim() !== `${symbol} ${name}`)
      protocolError("回應格式錯誤", "成交明細的代號與名稱欄位不符");
    const quantity = finiteNumber(cells[3], "rows[].成交股");
    const price = finiteNumber(cells[4], "rows[].成交均價");
    const fee = finiteNumber(cells[5], "rows[].手續費");
    const cost = finiteNumber(cells[6], "rows[].投入成本");
    checkAmount(quantity, "rows[].成交股", "> 0");
    checkAmount(price, "rows[].成交均價", "> 0");
    checkAmount(fee, "rows[].手續費", "≥ 0");
    checkAmount(cost, "rows[].投入成本", "> 0");
    // 均價與數量都是四捨五入後的顯示值，容許對應的誤差。
    if (Math.abs(quantity * price + fee - cost) > quantity * 0.006 + 0.05)
      protocolError("的投入成本與成交金額加手續費不符");
    return {
      key: [tradeDate, "B", symbol, quantity, price].join(":"),
      symbol,
      name,
      tradeDate,
      side: "B" as const,
      quantity,
      price,
      amount: -cost,
      currency: context.currency,
      market: context.market,
      fee,
      ...(cells[9]!.trim() ? { inventoryType: cells[9]!.trim() } : {}),
    };
  });
  return uniqueTradeKeys(trades);
}
