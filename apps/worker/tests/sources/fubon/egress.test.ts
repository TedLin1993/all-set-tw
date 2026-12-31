import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "@cloudflare/puppeteer";
import {
  classifyFubonRequest,
  clearFubonStaticCache,
  enableFubonEgress,
  exchangeAction,
  exchangeToRecord,
} from "../../../src/sources/fubon/egress";

const ORIGIN = "https://ebank.taipeifubon.com.tw";

type Listener = (event: unknown) => void;

function fakeSession(
  cookies: Array<{ name: string; value: string; path: string }>,
) {
  const listeners = new Map<string, Listener>();
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const session = {
    on: (name: string, listener: Listener) => listeners.set(name, listener),
    send: vi.fn(
      async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, params });
        if (method === "Network.getCookies") return { cookies };
        return {};
      },
    ),
  };
  const page = {
    createCDPSession: async () => session,
  } as unknown as Page;
  const pause = async (event: Record<string, unknown>) => {
    listeners.get("Fetch.requestPaused")!(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { page, sent, pause };
}

function paused(
  requestId: string,
  url: string,
  resourceType: string,
  extra: Record<string, unknown> = {},
) {
  return {
    requestId,
    resourceType,
    request: { url, method: "GET", headers: {}, ...extra },
  };
}

afterEach(() => clearFubonStaticCache());

describe("台北富邦網銀請求攔截", () => {
  it("只代發網銀的文件、腳本、樣式、XHR 與驗證碼圖片", () => {
    expect(
      classifyFubonRequest(`${ORIGIN}/B2C/x.faces`, "Document", "GET"),
    ).toBe("proxy");
    expect(
      classifyFubonRequest(`${ORIGIN}/B2C/inc/js/a.js`, "Script", "GET"),
    ).toBe("proxy");
    expect(
      classifyFubonRequest(`${ORIGIN}/B2C/B2CLoginServlet`, "XHR", "POST"),
    ).toBe("proxy");
    expect(
      classifyFubonRequest(
        `${ORIGIN}/B2C/captchaImage?timestamp=1`,
        "Image",
        "GET",
      ),
    ).toBe("proxy");
    expect(
      classifyFubonRequest(`${ORIGIN}/B2C/inc/img/a.png`, "Image", "GET"),
    ).toBe("abort");
    expect(classifyFubonRequest(`${ORIGIN}/B2C/font.woff`, "Font", "GET")).toBe(
      "abort",
    );
    expect(
      classifyFubonRequest("https://ccdp.fubon.com/session.json", "XHR", "GET"),
    ).toBe("abort");
    expect(classifyFubonRequest(`${ORIGIN}/B2C/x`, "XHR", "PUT")).toBe("abort");
    expect(
      classifyFubonRequest(
        "http://ebank.taipeifubon.com.tw/B2C/",
        "Document",
        "GET",
      ),
    ).toBe("abort");
  });

  it("代發網銀請求並回填狀態、標頭與內容；第三方請求直接中止", async () => {
    const { page, sent, pause } = fakeSession([
      { name: "JSESSIONID", value: "s", path: "/" },
    ]);
    const egress = vi.fn(async (_request: Request) => {
      const response = new Response("<html></html>", {
        status: 302,
        headers: { location: "/B2C/next.faces", "content-type": "text/html" },
      });
      response.headers.append("set-cookie", "A=1; Path=/");
      response.headers.append("set-cookie", "B=2; Path=/");
      return response;
    });
    const stats = await enableFubonEgress(page, egress);
    expect(sent[0]).toEqual({
      method: "Fetch.enable",
      params: { patterns: [{ urlPattern: "*", requestStage: "Request" }] },
    });

    await pause(
      paused("r1", `${ORIGIN}/B2C/B2CLoginServlet`, "XHR", {
        method: "POST",
        postData: "action=checkLogin",
        headers: { Cookie: "stale=1" },
      }),
    );
    await pause(
      paused(
        "r2",
        "https://ccdp.fubon.com/2364/js/events/v10/session.json",
        "XHR",
      ),
    );

    expect(egress).toHaveBeenCalledTimes(1);
    const forwarded = egress.mock.calls[0]![0];
    expect(forwarded.method).toBe("POST");
    expect(forwarded.redirect).toBe("manual");
    expect(forwarded.headers.get("cookie")).toBe("JSESSIONID=s");
    expect(await forwarded.text()).toBe("action=checkLogin");
    const fulfill = sent.find(
      (call) => call.method === "Fetch.fulfillRequest",
    )!.params;
    expect(fulfill.requestId).toBe("r1");
    expect(fulfill.responseCode).toBe(302);
    expect(Buffer.from(fulfill.body as string, "base64").toString()).toBe(
      "<html></html>",
    );
    expect(
      (fulfill.responseHeaders as Array<{ name: string }>).filter(
        (h) => h.name === "set-cookie",
      ),
    ).toHaveLength(2);
    expect(
      sent.find((call) => call.method === "Fetch.failRequest")!.params,
    ).toEqual({ requestId: "r2", errorReason: "BlockedByClient" });
    expect(stats).toMatchObject({ proxied: 1, aborted: 1, failed: 0 });
  });

  it("只保留登入 servlet 與官方登出的交換紀錄", () => {
    const json = Buffer.from('{"result":false,"errorCode":"0290"}');
    expect(exchangeAction("action=checkLogin&menuId=CMF06")).toBe("checkLogin");
    expect(exchangeAction("ajaxAction=doLogoutAction")).toBe("doLogoutAction");
    expect(exchangeAction(undefined)).toBeUndefined();
    expect(
      exchangeToRecord(
        `${ORIGIN}/B2C/B2CLoginServlet`,
        "POST",
        "action=login",
        200,
        json,
      ),
    ).toMatchObject({ action: "login", json: { errorCode: "0290" } });
    expect(
      exchangeToRecord(
        `${ORIGIN}/B2C/B2CLoginServlet`,
        "POST",
        "action=login",
        500,
        Buffer.from("<html>"),
      ),
    ).toEqual({
      path: "/B2C/B2CLoginServlet",
      action: "login",
      status: 500,
      json: undefined,
    });
    expect(
      exchangeToRecord(
        `${ORIGIN}/B2C/common/ContextFrame.faces`,
        "POST",
        "ajaxAction=doLogoutAction&javax.faces.ViewState=x",
        200,
        Buffer.from(""),
      ),
    ).toEqual({
      path: "/B2C/common/ContextFrame.faces",
      action: "doLogoutAction",
      status: 200,
    });
    expect(
      exchangeToRecord(
        `${ORIGIN}/B2C/common/ContextFrame.faces`,
        "POST",
        "ajaxAction=doAjaxGetPMCount",
        200,
        Buffer.from("{}"),
      ),
    ).toBeUndefined();
    expect(
      exchangeToRecord(
        `${ORIGIN}/B2C/B2CLoginServlet`,
        "GET",
        undefined,
        200,
        json,
      ),
    ).toBeUndefined();
  });
});
