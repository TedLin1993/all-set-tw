import {
  createMcpHandler,
  McpServer,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import {
  CASH_FLOW_INCLUSIONS,
  connectorCatalog,
  PAYMENT_REMINDER_DAYS,
  type ConnectorId,
} from "@taiwan-fin-hub/shared";
import { z } from "zod";
import { sanitizeDatabaseError } from "../../db";
import type { Env } from "../../platform/env";
import { honoFactory } from "../../platform/hono";
import { isDemoMode } from "../../platform/http";
import { monthRangeQuerySchema } from "../../platform/month-range";
import { mcpManualTransactionsSchema } from "../manual-transactions/schema";
import {
  API_METHODS,
  WRITE_API_METHODS,
  callApi,
  listApiEndpoints,
  recordManualTransactions,
  serializeApiResult,
  startSyncs,
  type ApiApp,
  type ApiCallInput,
  type ApiExecutionContext,
} from "./api";
import {
  McpToolInputError,
  getFinancialOverview,
  getCashFlow,
  getSyncStatus,
  getUpcomingPayments,
  listAccounts,
  listInvestmentHoldings,
  searchActivities,
} from "./service";

const isoDate = z.iso.date();
const CONNECTOR_IDS = Object.keys(connectorCatalog) as [
  ConnectorId,
  ...ConnectorId[],
];
const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

type ApiContext = {
  api: ApiApp;
  request: Request;
  env: Env;
  executionCtx: ApiExecutionContext;
};

/** 以 JSON 文字回傳；錯誤只回通用訊息，細節消毒後寫入 log。 */
async function jsonResult(tool: string, load: () => Promise<unknown>) {
  try {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(await load()) }],
    };
  } catch (error) {
    if (error instanceof McpToolInputError)
      return {
        isError: true,
        content: [{ type: "text" as const, text: error.message }],
      };
    const safeError = sanitizeDatabaseError(error);
    console.error(
      JSON.stringify({
        event: "mcp_tool_failed",
        tool,
        message:
          safeError instanceof Error ? safeError.message : String(safeError),
      }),
    );
    return {
      isError: true,
      content: [{ type: "text" as const, text: "讀取資料失敗，請稍後再試。" }],
    };
  }
}

// 身分驗證由 Composition Root 掛在 /mcp 的 accessMiddleware 負責。
// 查詢工具直接讀取資料；其餘讀取經 query_api、編輯經 call_api、同步經 sync_sources 走 /api，
// 由同一套 Access 驗證、Zod 驗證與錯誤處理把關。
function createServer(
  db: D1Database,
  accessEmail: string | undefined,
  apiContext: ApiContext,
) {
  const server = new McpServer(
    { name: "all-set-tw", version: "0.1.0" },
    {
      instructions:
        "日期以台灣時間為準。月收支優先用 get_monthly_cash_flow，明細用 search_activity。資料過舊或不完整時說明限制。經使用者同意才同步或變更資料，背景同步完成後再查詢。",
    },
  );

  server.registerTool(
    "whoami",
    {
      description: "回傳目前透過 Cloudflare Access 登入的使用者。",
      annotations: READ_ONLY,
    },
    async () => ({
      content: [
        {
          type: "text",
          text: accessEmail
            ? `已登入：${accessEmail}`
            : "已通過驗證，但沒有可顯示的 email（本機開發或 service token）。",
        },
      ],
    }),
  );

  server.registerTool(
    "get_financial_overview",
    {
      description:
        "新台幣淨資產＝資產－信用卡欠款－貸款，負卡債為溢繳。dataQuality.incomplete 時請說明原因：來源超過 48 小時或從未同步成功（sources[].stale）、欠款餘額不全（debtBalancesComplete=false）或缺匯率（missingExchangeRateCurrencies 未計入）。",
      annotations: READ_ONLY,
    },
    () => jsonResult("get_financial_overview", () => getFinancialOverview(db)),
  );

  server.registerTool(
    "list_accounts",
    {
      description:
        "原幣帳戶餘額與手動資產，欠款為負，帳號僅末四碼。transactionsUnavailableReason=no_permission 表示只同步餘額，互轉可能誤計收支，可向銀行申請明細權限。",
      annotations: READ_ONLY,
    },
    () => jsonResult("list_accounts", () => listAccounts(db)),
  );

  server.registerTool(
    "list_investment_holdings",
    {
      description:
        "列出股票、ETF、基金、加密貨幣等投資部位的最新持倉（原幣別市值與數量）。",
      annotations: READ_ONLY,
    },
    () =>
      jsonResult("list_investment_holdings", () => listInvestmentHoldings(db)),
  );

  server.registerTool(
    "get_monthly_cash_flow",
    {
      description:
        "台幣月收支及分類統計，已配對發票與刷卡不重算、退款沖減支出，excludedCount 為排除筆數。month 預設台北本月，跨月用 from、to（YYYY-MM，含頭尾，最多 12 個月），結果在 months。",
      inputSchema: monthRangeQuerySchema,
      annotations: READ_ONLY,
    },
    (input) =>
      jsonResult("get_monthly_cash_flow", () => getCashFlow(db, input)),
  );

  server.registerTool(
    "search_activity",
    {
      description:
        "依日期或關鍵字查活動，無 query 須帶 from。由新到舊每頁 30 筆，truncated 時以 nextCursor 續查。amount 原幣負數為支出，金額篩選按目前匯率換算台幣，缺匯率略過。交易附 transactionId、hasMatchedInvoice，手動記錄附 externalId 供修改、manualTransactionId 供刪除。",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe("關鍵字，例如商家、品項、帳戶名稱或備註內容。"),
          category: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe("分類名稱，須與結果的 category 完全相同，例如餐飲。"),
          from: isoDate.optional().describe("起始日期 YYYY-MM-DD（含）。"),
          to: isoDate.optional().describe("結束日期 YYYY-MM-DD（含）。"),
          source: z
            .enum(["all", "bank", "card", "invoice", "manual"])
            .optional()
            .describe(
              "bank 為存款帳戶、card 為信用卡、invoice 為電子發票、manual 為手動記錄的現金收支。",
            ),
          flow: z.enum(["all", "income", "expense"]).optional(),
          minAmount: z
            .number()
            .nonnegative()
            .optional()
            .describe("活動總額絕對值下限（新台幣，含）。"),
          maxAmount: z
            .number()
            .nonnegative()
            .optional()
            .describe("活動總額絕對值上限（新台幣，含）。"),
          cashFlowInclusion: z
            .enum(CASH_FLOW_INCLUSIONS)
            .optional()
            .describe(
              "all 查全部活動（預設），included 只查計入收支，excluded 只查不計入收支。",
            ),
          cursor: z
            .string()
            .max(500)
            .optional()
            .describe("上一次回傳的 nextCursor，其他參數須與上一次相同。"),
        })
        .refine(
          (value) => !value.from || !value.to || value.from <= value.to,
          "from 不可晚於 to。",
        )
        .refine(
          (value) =>
            value.minAmount == null ||
            value.maxAmount == null ||
            value.minAmount <= value.maxAmount,
          "minAmount 不可大於 maxAmount。",
        )
        .refine(
          (value) => value.query !== undefined || value.from !== undefined,
          "省略 query 時須帶 from。",
        ),
      annotations: READ_ONLY,
    },
    (input) => jsonResult("search_activity", () => searchActivities(db, input)),
  );

  server.registerTool(
    "get_upcoming_payments",
    {
      description: `${PAYMENT_REMINDER_DAYS} 天內到期或逾期的未清償卡費與貸款。covered 已備足，insufficient_funds 的 shortfall 為差額，collection_failed 扣款未完成，confirm 待確認。stale 表示款項過舊，balanceCheck=stale 表示扣款餘額逾 48 小時未比對。missingDueDate 有資料時即使 payments 為空也須提醒向銀行確認。`,
      annotations: READ_ONLY,
    },
    () => jsonResult("get_upcoming_payments", () => getUpcomingPayments(db)),
  );

  server.registerTool(
    "get_sync_status",
    {
      description:
        "已設定來源的 connectorId、同步進度與最近結果。running 含排隊中，manualRun 為最近一次手動同步，needs_user_action 須到網頁完成驗證或更新帳密。",
      annotations: READ_ONLY,
    },
    () => jsonResult("get_sync_status", () => getSyncStatus(db)),
  );

  server.registerTool(
    "sync_sources",
    {
      description:
        "將指定來源排入背景同步，queued 僅代表排入，請以 get_sync_status 確認，勿重複觸發。同步全部前提醒 Browser 每日額度可能耗盡，若已用完請等台灣時間早上 8 點重置。",
      inputSchema: z.object({
        connectorIds: z
          .array(z.enum(CONNECTOR_IDS))
          .min(1)
          .max(CONNECTOR_IDS.length)
          .describe('要同步的資料來源 ID，例如 ["esun", "sinopac"]。'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ connectorIds }) =>
      jsonResult("sync_sources", () =>
        startSyncs(
          apiContext.api,
          apiContext.request,
          apiContext.env,
          apiContext.executionCtx,
          connectorIds,
        ),
      ),
  );

  server.registerTool(
    "record_manual_transactions",
    {
      description:
        "只記使用者明確提供日期與金額的現金交易，避免重複記錄。每筆新交易用不同 UUID，重試或修改沿用 externalId。ATM 提款用 transfer_in。刪除用 call_api DELETE /manual-transactions/<manualTransactionId>。",
      inputSchema: mcpManualTransactionsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const { isError, response } = await recordManualTransactions(
          apiContext.api,
          apiContext.request,
          apiContext.env,
          apiContext.executionCtx,
          input,
        );
        return {
          isError,
          content: [{ type: "text" as const, text: JSON.stringify(response) }],
        };
      } catch (error) {
        const safeError = sanitizeDatabaseError(error);
        console.error(
          JSON.stringify({
            event: "mcp_tool_failed",
            tool: "record_manual_transactions",
            message:
              safeError instanceof Error
                ? safeError.message
                : String(safeError),
          }),
        );
        return {
          isError: true,
          content: [{ type: "text" as const, text: "寫入失敗，請稍後再試。" }],
        };
      }
    },
  );

  server.registerTool(
    "list_api_endpoints",
    {
      description:
        "不帶參數列出 API 清單。以 query 搜尋路徑或用途，可搭配 method、resource 取得端點說明。resource=connectors 另含帳密欄位規格。",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).optional(),
        method: z.enum(API_METHODS).optional(),
        resource: z
          .string()
          .max(50)
          .optional()
          .describe("端點類別，為路徑第一段，例如 bank、classification。"),
      }),
      annotations: READ_ONLY,
    },
    ({ resource, ...filters }) =>
      jsonResult("list_api_endpoints", async () =>
        listApiEndpoints(apiContext.api, resource, filters),
      ),
  );

  const pathSchema = z
    .string()
    .regex(/^\/[^?#]*$/, "path 須以 / 開頭，query 改用 query 參數。")
    .max(500)
    .describe("不含 /api 前綴，例如 /classification/rules。");
  const querySchema = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional();

  // 讀取與寫入分成兩個工具：query_api 只能 GET，標示唯讀讓 AI 助理不必逐次確認；
  // call_api 只接受寫入方法，標示 destructiveHint 讓 AI 助理執行前詢問使用者。
  server.registerTool(
    "query_api",
    {
      description:
        "以 GET 讀取網頁版 API（例如交易、發票、帳單、分類規則、排程與同步狀態），只讀不寫；端點與 query 格式見 list_api_endpoints。回傳 status、分頁 headers 與 JSON body；回應過大時回傳 RESPONSE_TOO_LARGE 而不含內容，請以 limit、cursor 分頁或縮小月份範圍。",
      inputSchema: z.object({ path: pathSchema, query: querySchema }),
      annotations: READ_ONLY,
    },
    (input) => apiResult("query_api", { method: "GET", ...input }),
  );

  server.registerTool(
    "call_api",
    {
      description:
        "以 POST、PUT、PATCH、DELETE 呼叫網頁版 API，編輯資料（分類、規則、手動資產、扣款帳戶、排程、通知、資料來源設定等）；同步請改用 sync_sources。端點與 body 格式見 list_api_endpoints。會直接變更資料，執行前請向使用者確認；讀取請改用 query_api。回傳 status、分頁 headers 與 JSON body。",
      inputSchema: z.object({
        method: z.enum(WRITE_API_METHODS),
        path: pathSchema,
        query: querySchema,
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("JSON body。"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    (input) => apiResult("call_api", input),
  );

  async function apiResult(tool: string, input: ApiCallInput) {
    try {
      const result = await callApi(
        apiContext.api,
        apiContext.request,
        apiContext.env,
        apiContext.executionCtx,
        input,
      );
      const { text, tooLarge } = serializeApiResult(input.method, result);
      return {
        isError: tooLarge || result.status >= 400,
        content: [{ type: "text" as const, text }],
      };
    } catch (error) {
      const safeError = sanitizeDatabaseError(error);
      console.error(
        JSON.stringify({
          event: "mcp_tool_failed",
          tool,
          message:
            safeError instanceof Error ? safeError.message : String(safeError),
        }),
      );
      return {
        isError: true,
        content: [
          { type: "text" as const, text: "呼叫 API 失敗，請稍後再試。" },
        ],
      };
    }
  }

  return server;
}

/** api 為 Composition Root 組裝好的 /api app，query_api 與 call_api 在同一個 Worker 內呼叫它。 */
export function createMcpRoutes(api: ApiApp) {
  const mcpRoutes = honoFactory.createApp();

  mcpRoutes.all("/", (c) => {
    // Demo 站不開放 MCP，避免公開可被任意呼叫的端點。
    if (isDemoMode(c.env)) return c.notFound();

    const request = c.req.raw;
    const rejected = originValidationResponse(request, [
      new URL(request.url).hostname,
    ]);
    if (rejected) return rejected;

    let executionCtx: ApiExecutionContext;
    try {
      executionCtx = c.executionCtx;
    } catch {
      // 測試環境沒有 ExecutionContext。
    }
    const accessEmail = c.get("accessEmail");
    return createMcpHandler(() =>
      createServer(c.env.DB, accessEmail, {
        api,
        request,
        env: c.env,
        executionCtx,
      }),
    ).fetch(request);
  });

  return mcpRoutes;
}
