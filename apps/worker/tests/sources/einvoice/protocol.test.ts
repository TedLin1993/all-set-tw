import { expect, it } from "vitest";
import {
  fetchEInvoiceInvoiceDetail,
  initializeEInvoiceSync,
  parseInvoiceConfig,
} from "../../../src/sources/einvoice/protocol";
import { isEinvoiceUserActionError } from "../../../src/sources/einvoice/sync";
import {
  EInvoiceResponseError,
  EInvoiceV2Client,
} from "../../../src/sources/einvoice/v2-client";

const config = parseInvoiceConfig({
  mobile: "test",
  password: "test",
  mobileBarcode: "/EXAMPLE",
  sid: "test",
  token: "test",
  loginAppId: "test",
  loginLiat: 1,
  loginSsMe: "test",
});

function responses(...bodies: string[]) {
  return new EInvoiceV2Client({
    fetchImpl: async () => new Response(bodies.shift()),
  });
}

const empty = JSON.stringify({ result: 0, payload: { data: [] } });
it.each([
  [
    '{"carrierQueryList":{"code":"503","msg":"系統維護中","details":[]}}',
    "代碼 503）（平台訊息：系統維護中",
  ],
  [
    '{"carrierQueryList":{"code":"200"},"cloudPrizeInvList":[]}',
    "找不到發票清單陣列",
  ],
  ["   ", "HTTP 200）收到空白回應"],
  [
    "<html><title>系統維護公告</title><body>private</body></html>",
    "網頁標題：系統維護公告",
  ],
  [
    '{"payload":{"data":[]},"result":{"headers":[{"invDate":"2026/01/01"}]}}',
    "多個候選陣列",
  ],
  [
    '{"payload":{"data":[]},"headers":{"data":[{"invDate":"2026/01/01"}]}}',
    "多個候選陣列",
  ],
  ["invalid", "無法解析的 JSON"],
  [
    '{"payload":{"warnings":[]},"msg":"服務暫停"}',
    "找不到發票清單陣列（平台訊息：服務暫停）",
  ],
  [
    '{"result":"1","payload":{"data":[],"message":"系統忙碌"}}',
    "代碼 1）（平台訊息：系統忙碌",
  ],
  ['{"data":[{}]}', "缺少發票日期"],
  ['{"success":false,"data":[]}', "回應錯誤"],
  ['{"data":[null]}', "包含無效資料"],
])("第二期清單異常時整次初始化失敗 (%#)", async (body, reason) => {
  await expect(
    initializeEInvoiceSync(config, { client: responses(empty, body) }),
  ).rejects.toThrow(reason);
});

it("允許明確的空清單，明細格式錯誤時不回傳空品項", async () => {
  const header = JSON.stringify({
    cloudPrizeInvList: [{}],
    carrierQueryList: {
      code: "200",
      msg: "執行成功",
      details: [{ invNum: "AB12345678", invDate: "2026/01/01", amount: 10 }],
    },
  });
  const { session, detailTasks } = await initializeEInvoiceSync(config, {
    client: responses(empty, header),
  });
  expect(detailTasks).toHaveLength(1);
  const detail = (body: string) =>
    fetchEInvoiceInvoiceDetail(session, detailTasks[0]!, {
      client: responses(body),
    });
  await expect(
    detail('{"items":{"data":[{"amount":10}]}}'),
  ).resolves.toMatchObject({ invoiceLineItems: [{ amount: 10 }] });
  await expect(
    detail('{"payload":{"details":[]},"items":{"data":[{"amount":10}]}}'),
  ).rejects.toThrow("多個候選陣列");
  await expect(
    detail('{"code":500,"msg":"private","details":[]}'),
  ).rejects.toThrow(/^發票明細查詢（HTTP 200）回應錯誤（代碼 500）。$/);
  await expect(detail('{"payload":{}}')).rejects.toThrow("找不到發票明細陣列");
  await expect(
    detail('{"payload":{"details":[]},"data":{"items":[{"amount":1}]}}'),
  ).rejects.toThrow("多個候選陣列");
  await expect(
    detail("<title>測試姓名 帳號驗證 OTP</title>private"),
  ).rejects.toThrow(/^發票明細查詢（HTTP 200）收到非預期網頁。$/);
  await expect(detail('{"payload":{"details":[]}}')).resolves.toMatchObject({
    invoiceLineItems: [],
  });
});

it("保留工作階段失效的 HTTP 狀態，不附上敏感訊息", async () => {
  const client = new EInvoiceV2Client({
    fetchImpl: async () =>
      Response.json({ message: "手機：0912345678" }, { status: 401 }),
  });
  await expect(initializeEInvoiceSync(config, { client })).rejects.toThrow(
    /^發票清單查詢（HTTP 401）回應錯誤。$/,
  );
});

it("HTTP 錯誤的診斷文字不會改變重試判斷", () => {
  expect(
    isEinvoiceUserActionError(
      new EInvoiceResponseError("帳號驗證 OTP HTTP 401", 400),
    ),
  ).toBe(false);
  expect(
    isEinvoiceUserActionError(new EInvoiceResponseError("服務暫停", 401)),
  ).toBe(true);
});
