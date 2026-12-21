import type { Hono } from "hono";
import {
  CLASSIFICATION_RULE_FIELDS,
  CLASSIFICATION_RULE_OPERATORS,
  connectorCatalog,
  type ConnectorCredentialField,
  type ConnectorId,
} from "@taiwan-fin-hub/shared";
import { z } from "zod";
import type { AppBindings, Env } from "../../platform/env";
import { manualSyncBody } from "../sync/registry";

/** MCP 透過同一個 /api app 呼叫網頁版的全部功能；只需要 fetch 與路由清單。 */
export type ApiApp = Pick<Hono<AppBindings>, "fetch" | "routes">;
export type ApiExecutionContext = Parameters<ApiApp["fetch"]>[2];

export const API_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const WRITE_API_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
export type ApiMethod = (typeof API_METHODS)[number];

export type ApiCallInput = {
  method: ApiMethod;
  path: string;
  query?: Record<string, string | number | boolean>;
  body?: Record<string, unknown>;
};

// 只轉送 Access 身分；/api 的 accessMiddleware 會再驗證一次。
const FORWARDED_REQUEST_HEADERS = ["Cf-Access-Jwt-Assertion", "Cookie"];
const RETURNED_RESPONSE_HEADERS = [
  "X-Has-More",
  "X-Next-Cursor",
  "Retry-After",
];

const MONTH_RANGE =
  "query：month=YYYY-MM，或 from、to=YYYY-MM；三者皆省略時以 limit、cursor 分頁（cursor 取自回應的 X-Next-Cursor）。";
const PAGINATION =
  "query：limit、cursor 分頁（cursor 取自回應的 X-Next-Cursor）。";
const SCHEDULE_FIELDS =
  "intervalMinutes 為支援的同步間隔分鐘數，preferredTime 為 HH:mm，preferredWeekdays 為 0–6（0 為週日）";

const SYNC_USAGE =
  "同步請改用 sync_sources 工具（背景執行、自動處理驗證碼），結果以 get_sync_status 查詢；只有使用者要親自輸入驗證碼或 OTP 時，才以 call_api 呼叫 /connectors/<id>/captcha 與帶 body 的 /connectors/<id>/sync。";

const ENDPOINT_NOTES: Record<string, string> = {
  "GET /runtime": "部署模式（是否為 Demo）。",
  "GET /exchange-rates": "目前匯率。",
  "GET /exchange-rates/currencies": "已記錄的幣別。",
  "POST /exchange-rates/refresh": "立即更新匯率。",
  "GET /manual-assets": "手動記錄的其他資產。",
  "POST /manual-assets":
    "新增手動資產。body：name、category（請使用 real_estate 不動產、insurance 保險、vehicle 交通工具、other 其他，網頁版依此顯示類別名稱）、note?、currency（TWD、USD、JPY、EUR，預設 TWD）、value、date（YYYY-MM-DD）。",
  "PUT /manual-assets/:id":
    "修改手動資產。body 為 POST 欄位的任意子集；value 與 date 須同時提供，note 可為 null。",
  "DELETE /manual-assets/:id": "刪除手動資產。",
  "GET /manual-assets/:id/history": "手動資產的歷史價值。",
  "POST /manual-assets/:id/history": "新增或覆寫某日價值。body：value、date。",
  "DELETE /manual-assets/:id/history/:date":
    "刪除某日價值（date 為 YYYY-MM-DD）。",
  "POST /manual-transactions":
    "記錄現金收支並更新現金餘額；請改用 record_manual_transactions 工具，body 與該工具的輸入相同。",
  "DELETE /manual-transactions/:id":
    "刪除一筆手動記錄並重算現金餘額；id 為 search_activity 回傳的 manualTransactionId，只能刪除手動記錄。",
  "GET /invoices": `電子發票。${MONTH_RANGE}`,
  "GET /invoice-detail": "發票明細。query：invoiceId。",
  "GET /invoices/:invoiceId": "發票明細。",
  "PATCH /invoices/:invoiceId/calculation":
    "設定發票是否排除統計。body：excludedFromCalculation（boolean）。",
  "GET /classification/ai": "AI 自動分類狀態。",
  "PUT /classification/ai": "開關 AI 自動分類。body：enabled（boolean）。",
  "POST /classification/ai/backfill": "以 AI 分類過去的活動（須先開啟）。",
  "DELETE /classification/ai/results": "清除所有 AI 分類結果。",
  "GET /classification/categories": "分類清單。",
  "POST /classification/categories": "新增分類。body：label（最多 24 字）。",
  "GET /classification/rules": "分類規則。",
  "POST /classification/rules": `新增分類規則。body：categoryId、field（${CLASSIFICATION_RULE_FIELDS.join("、")}）、operator（${CLASSIFICATION_RULE_OPERATORS.join("、")}）、pattern、priority?（0–10000）、description?、excludedFromCalculation?、targetType?（bank_transaction）。`,
  "PUT /classification/rules/:ruleId":
    "修改分類規則。body 為 categoryId、operator、pattern、priority、enabled、description（可為 null）、excludedFromCalculation 的任意非空子集。",
  "DELETE /classification/rules/:ruleId": "刪除分類規則。",
  "PUT /classification/rules/order":
    "重新排序規則。body：ruleIds（完整的規則 ID 陣列，依新順序）。",
  "PUT /classification/overrides/:targetType/*":
    "手動指定單筆交易分類。路徑為 /classification/overrides/bank_transaction/<交易 ID>，body：categoryId。",
  "DELETE /classification/overrides/:targetType/*":
    "移除單筆交易的手動分類，路徑同上。",
  "POST /activity/recurring-expenses/manual":
    "新增定期支出預估，預設台幣。可指定 transactionId 沿用來源交易幣別與帳戶，accountId 須相符。body 包含 name、kind（固定轉帳、生活帳單或訂閱服務）、amount、interval（1、2、3、6、12 個月）、next（YYYY-MM-DD）、accountId（可為 null）。",
  "PUT /activity/recurring-expenses/manual/:id":
    "修改手動定期支出，body 同新增但不接受 transactionId，已關聯時不可更換帳戶。",
  "DELETE /activity/recurring-expenses/manual/:id":
    "刪除手動定期支出並解除合併。",
  "GET /activity/recurring-expenses":
    "定期支出辨識、扣款歷程、每月平均及本月待扣預估，包含暫停及排除項目。",
  "POST /activity/recurring-expenses/analyze":
    "以最近十二個月的銀行交易重新分析並保存定期支出，無需 body。",
  "GET /activity/recurring-preferences":
    "查詢已設定的定期支出名稱及追蹤決定，依辨識鍵索引。",
  "PATCH /activity/recurring-preferences":
    "修改單一定期支出偏好。body 包含 key（沿用查詢回傳的辨識鍵）及 changes（name、kind、manualId（合併）、distinctId（分開）、excluded、cancelledAt 中要變更的欄位）。日期為最後扣款日，名稱、類型與日期可用 null 清除。onlyIfMissing 僅供匯入舊設定。",
  "GET /activity/bounds": "最早的活動月份（YYYY-MM），沒有活動時為 null。",
  "GET /activity/search":
    "搜尋活動。query：q、minAmount?、maxAmount?（台幣絕對值，關鍵字與金額至少提供一項）、cashFlowInclusion?（all 全部、included 計入收支、excluded 不計入收支）、from?、to?（YYYY-MM-DD）、source?（all、bank、card、invoice、manual）、flow?（all、income、expense）、category?、cursor?。",
  "GET /activity/invoice-mappings": `發票與交易的手動配對。${MONTH_RANGE}`,
  "PUT /activity/invoice-mappings/:invoiceId":
    "手動配對發票與交易。body 含 transactionId。選填 summaryPrefix 可為本次配對的賣方建立刷卡摘要前綴規則，限同日台幣刷卡支出高於發票金額。",
  "GET /activity/invoice-matching-rules":
    "列出發票賣方與刷卡摘要前綴的配對規則。",
  "DELETE /activity/invoice-matching-rules/:id":
    "刪除發票配對規則。已手動配對的紀錄會保留。",
  "DELETE /activity/invoice-mappings/:invoiceId": "取消發票的手動配對。",
  "GET /bank/accounts": "存款、信用卡與貸款帳戶及最新餘額。",
  "PUT /bank/accounts/:id/payment-account":
    "設定信用卡或貸款的扣款帳戶。body：paymentAccountId（存款帳戶 ID，或 null 取消）。",
  "DELETE /bank/accounts/:id/payment-account": "取消扣款帳戶設定。",
  "GET /bank":
    "銀行帳戶與交易，由新到舊。query：month=YYYY-MM，或 from、to=YYYY-MM；可加 limit（1–100）、cursor 在該區間內分頁，省略月份時對全部交易分頁（cursor 取自回應的 X-Next-Cursor）。交易多的月份請帶 limit（建議 30），每頁都含完整的 accounts。",
  "GET /bank/transactions":
    "依 ID 讀取交易。query：ids（可重複，1–100 個交易 ID）；不存在或已隱藏的交易不回傳。",
  "GET /bank/bills": `信用卡帳單。${MONTH_RANGE}`,
  "PATCH /bank/transactions/:transactionId/calculation":
    "設定交易是否排除統計。transactionId 可從 search_activity 取得。body：excludedFromCalculation（boolean）。",
  "PUT /bank/transactions/:transactionId/note":
    "設定交易備註，會覆寫原有內容。body：note（字串，最多 500 字；空字串清除備註）。",
  "GET /investments": `最新投資持倉。${PAGINATION}`,
  "GET /investment-transactions": `投資交易紀錄。${MONTH_RANGE}`,
  "GET /history/net-worth/chart": "淨資產歷史圖表資料。",
  "GET /history/net-worth": `淨資產歷史明細。${PAGINATION}`,
  "POST /history/net-worth/rebuild-bank":
    "依交易重建存款歷史餘額。body：from?、to?（YYYY-MM-DD）。",
  "GET /notifications/config": "推播通知設定。",
  "POST /notifications/subscriptions":
    "新增瀏覽器推播訂閱；需要瀏覽器產生的 PushSubscription，AI 助理通常不使用。",
  "DELETE /notifications/subscriptions/:id": "刪除推播訂閱。",
  "PUT /notifications/preferences":
    "通知偏好。body：success、failed、needsUserAction、paymentDue?（皆為 boolean）。",
  "POST /notifications/test": "傳送測試推播。",
  "POST /connectors/sinotrade/connect":
    "開始永豐金證券連線，開啟官方登入頁。body：platform?（newweb、savings，預設 newweb）。登入與憑證、OTP 驗證須由使用者在網頁版的資料來源面板親自完成，AI 助理通常不使用。",
  "POST /connectors/sinotrade/connect/status":
    "永豐金證券連線進度與待完成的驗證步驟，屬於網頁版連線流程。",
  "POST /connectors/sinotrade/connect/verify":
    "送出永豐金證券連線的驗證步驟，屬於網頁版連線流程。body：action（confirm_certificate、submit_birthday、request_otp、verify_otp、accept_terms）、values?。",
  "POST /connectors/sinotrade/connect/complete":
    "使用者登入後儲存永豐金證券的連線狀態，屬於網頁版連線流程。",
  "POST /connectors/sinotrade/connect/cancel": "取消進行中的永豐金證券連線。",
  "GET /connectors/:connectorId/settings":
    "資料來源設定狀態（不含帳密）。connectorId 見 connectors。",
  "PUT /connectors/:connectorId/settings":
    "儲存資料來源設定。body：config（物件，帳密欄位見 connectors 的 credentialFields）。",
  "DELETE /connectors/:connectorId/settings":
    "解除連結：刪除帳密與登入狀態並停止排程，同步中回 409。query：deleteData?（true 時一併刪除該來源的帳戶、交易、餘額、帳單、發票、投資資料與相關的分類、備註、發票配對，無法復原）。須先以 GET /connectors/:connectorId/data-summary 讓使用者確認筆數並明確同意後才呼叫。",
  "GET /connectors/:connectorId/data-summary":
    "解除連結並刪除資料時會刪除的筆數：data 為同步取得的資料，userEdits 為使用者做過、無法重建的調整。",
  "POST /connectors/einvoice/sync": "開始電子發票同步（Queue 背景執行）。",
  "POST /connectors/tdcc/sync":
    "開始集保同步（Queue 背景執行）。body：otp?、otpChannel?（email、sms）。",
  "POST /connectors/tdcc/sync/investments": "只同步集保持倉，body 同上。",
  "POST /connectors/tdcc/sync/bank": "只同步集保交割帳戶，body 同上。",
  "POST /connectors/tdcc/sync/trades": "只同步集保交易，body 同上。",
  "GET /sync-schedule": "預設排程。",
  "PUT /sync-schedule": `修改預設排程。body：intervalMinutes、preferredTime、preferredWeekdays（${SCHEDULE_FIELDS}）。`,
  "GET /sync-jobs":
    "各資料來源的排程與同步狀態。running 為 true 表示排隊或執行中；背景同步的結果見 manualRun 的 status、errorCode、lastError（電子發票與集保見 lastStatus、lastError）。",
  "PATCH /sync-jobs/:connectorId/:scope": `修改單一來源排程，scope 為 all。body：enabled?、nextRunAt?（ISO 時間）、scheduleMode?（inherit、custom）、intervalMinutes?、preferredTime?、preferredWeekdays?（${SCHEDULE_FIELDS}）。`,
  "GET /sync-reports/latest": "最新一次排程同步報告。",
  "GET /sync-reports/:batchId/activities": "同步報告的活動變化明細。",
  "POST /ocr/validate-number": "需要 image/jpeg body，無法透過 MCP 呼叫。",
};

const CONNECTOR_ROUTE = /^\/connectors\/([a-z0-9]+)\/(sync|captcha)$/;

function connectorRouteNote(path: string) {
  const match = CONNECTOR_ROUTE.exec(path);
  const connectorId = match?.[1];
  if (!match || !connectorId || !(connectorId in connectorCatalog)) return;
  const id = connectorId as ConnectorId;
  const title = connectorCatalog[id].title;
  if (match[2] === "captcha")
    return {
      note: `取得${title}的登入驗證碼圖片，供使用者親自輸入後帶入 POST /connectors/${id}/sync。一般同步會自動辨識驗證碼，不需要呼叫；每次呼叫會保留 Browser 約 2.5 分鐘並消耗每日額度，只在使用者要求手動輸入驗證碼時使用。`,
    };
  const body = manualSyncBody(id);
  return body
    ? {
        note: `同步${title}。一般不帶 body，交由 Queue 背景執行並自動處理驗證碼；只有使用者提供驗證碼或 OTP 時才帶 body，在請求內完成登入與同步。`,
        body: z.toJSONSchema(body.schema, {
          io: "input",
          unrepresentable: "any",
        }),
      }
    : { note: `同步${title}（Queue 背景執行）。` };
}

/** 回應超過此字元數時不回傳內容，避免單次讀取占滿 AI 助理的 context。 */
export const API_RESPONSE_MAX_CHARS = 60_000;

const API_USAGE =
  "GET 以 query_api 呼叫，其餘方法以 call_api 呼叫；路徑中的 :param 替換為實際值。回應與網頁版 /api 相同，錯誤為 { success: false, error: { code, message } }。";

/**
 * 不帶 resource 時只回各類別的端點清單；帶 resource（路徑第一段，例如 bank）時
 * 才回該類端點的用途與 body 格式，資料來源 ID 與帳密欄位在 connectors。
 */
export function listApiEndpoints(
  api: ApiApp,
  resource?: string,
  filters: { query?: string; method?: ApiMethod } = {},
) {
  const seen = new Set<string>();
  const byResource = new Map<string, { method: string; path: string }[]>();
  for (const { method, path } of api.routes) {
    if (!(API_METHODS as readonly string[]).includes(method)) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = path.split("/")[1] ?? "";
    byResource.set(name, [...(byResource.get(name) ?? []), { method, path }]);
  }
  const keyword = filters.query?.toLowerCase();
  const selected =
    resource !== undefined
      ? byResource.get(resource)
      : filters.query || filters.method
        ? [...byResource.values()].flat()
        : undefined;
  if (!selected)
    return {
      usage: `${API_USAGE}以 resource 指定下列其中一類，取得端點的用途、query 與 body 格式。`,
      sync: SYNC_USAGE,
      ...(resource === undefined
        ? {}
        : { error: `找不到 resource「${resource}」，請從 resources 擇一。` }),
      resources: [...byResource].map(([name, endpoints]) => ({
        resource: name,
        endpoints: endpoints.map(({ method, path }) => `${method} ${path}`),
      })),
    };
  return {
    usage: API_USAGE,
    sync: SYNC_USAGE,
    endpoints: selected
      .filter(
        (endpoint) => !filters.method || endpoint.method === filters.method,
      )
      .map(({ method, path }) => ({
        method,
        path,
        ...(connectorRouteNote(path) ?? {
          note: ENDPOINT_NOTES[`${method} ${path}`],
        }),
      }))
      .filter(
        ({ path, note }) =>
          !keyword ||
          [path, note].some((value) => value?.toLowerCase().includes(keyword)),
      ),
    ...(resource === "connectors"
      ? {
          connectors: Object.values(connectorCatalog).map((entry) => ({
            id: entry.id,
            title: entry.title,
            credentialFields: entry.credentialFields.map(
              ({ key, type, options }: ConnectorCredentialField) => ({
                key,
                type,
                ...(options
                  ? { options: options.map(({ value }) => value) }
                  : {}),
              }),
            ),
          })),
        }
      : {}),
  };
}

export type ApiCallResult = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
};

/** GET 仍按 JSON 長度限制回應，成功的寫入無須序列化成文字。 */
export function apiErrorText(method: ApiMethod, result: ApiCallResult) {
  if (method !== "GET" && result.status < 400) return;
  const text = JSON.stringify(result);
  if (method !== "GET" || text.length <= API_RESPONSE_MAX_CHARS)
    return result.status >= 400 ? text : undefined;
  return JSON.stringify({
    status: result.status,
    headers: result.headers,
    error: {
      code: "RESPONSE_TOO_LARGE",
      message: `回應共 ${text.length} 字元，超過上限 ${API_RESPONSE_MAX_CHARS}，未回傳內容。請改以 limit 搭配 cursor 分頁、縮小 month 或 from、to 的範圍，或改用 search_activity 等查詢工具。`,
    },
  });
}

/** 在同一個 Worker 內呼叫 /api，沿用網頁版的驗證、授權與錯誤處理。 */
export async function callApi(
  api: ApiApp,
  source: Request,
  env: Env,
  executionCtx: ApiExecutionContext,
  input: ApiCallInput,
): Promise<ApiCallResult> {
  // 只替換 pathname，避免 "//host" 之類的路徑改變請求的主機。
  const url = new URL(source.url);
  url.pathname = input.path;
  url.search = "";
  for (const [name, value] of Object.entries(input.query ?? {}))
    url.searchParams.set(name, String(value));

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = source.headers.get(name);
    if (value) headers.set(name, value);
  }
  const hasBody = input.method !== "GET" && input.body !== undefined;
  if (hasBody) headers.set("Content-Type", "application/json");

  const response = await api.fetch(
    new Request(url, {
      method: input.method,
      headers,
      body: hasBody ? JSON.stringify(input.body) : undefined,
    }),
    env,
    executionCtx,
  );
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // 非 JSON 回應以文字回傳。
  }
  const returnedHeaders = Object.fromEntries(
    RETURNED_RESPONSE_HEADERS.flatMap((name) => {
      const value = response.headers.get(name);
      return value ? [[name, value]] : [];
    }),
  );
  return { status: response.status, headers: returnedHeaders, body };
}

/** 經 /api 寫入手動記錄；回傳 API 的回應內容與是否失敗。 */
export async function recordManualTransactions(
  api: ApiApp,
  source: Request,
  env: Env,
  executionCtx: ApiExecutionContext,
  body: Record<string, unknown>,
) {
  const { status, body: response } = await callApi(
    api,
    source,
    env,
    executionCtx,
    { method: "POST", path: "/manual-transactions", body },
  );
  return { isError: status >= 400, response };
}

export type SyncStartResult =
  | { connectorId: ConnectorId; queued: true; runId: string }
  | {
      connectorId: ConnectorId;
      queued: false;
      error: { code: string; message: string };
    };

/**
 * 逐一呼叫各來源不帶 body 的同步端點，交由 Queue 背景執行；
 * 單一來源被拒絕（未設定、同步中）不影響其他來源。
 */
export async function startSyncs(
  api: ApiApp,
  source: Request,
  env: Env,
  executionCtx: ApiExecutionContext,
  connectorIds: readonly ConnectorId[],
): Promise<SyncStartResult[]> {
  const results: SyncStartResult[] = [];
  for (const connectorId of new Set(connectorIds)) {
    const { status, body } = await callApi(api, source, env, executionCtx, {
      method: "POST",
      path: `/connectors/${connectorId}/sync`,
    });
    const runId = (body as { runId?: unknown } | null)?.runId;
    if (status === 202 && typeof runId === "string" && runId) {
      results.push({ connectorId, queued: true, runId });
      continue;
    }
    const error = (body as { error?: { code?: unknown; message?: unknown } })
      ?.error;
    results.push({
      connectorId,
      queued: false,
      error: {
        code: typeof error?.code === "string" ? error.code : "SYNC_FAILED",
        message:
          typeof error?.message === "string"
            ? error.message
            : "無法開始同步，請稍後再試。",
      },
    });
  }
  return results;
}
