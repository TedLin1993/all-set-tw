import { describe, expect, it, vi } from "vitest";
import {
  createSinopacConnector,
  SINOPAC_SESSION_PROTOCOL,
  SinopacVerificationRequiredError,
} from "../../../src/sources/sinopac/connector";
import { parseSinopacConfig } from "../../../src/sources/sinopac/protocol";

describe("永豐 connector 安全錯誤處理", () => {
  it("HTTP 200 登入頁不進入帳戶 parser，也不記錄 response、session 或憑證", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const responseBody =
      "<html><body>m_login PRIVATE_HTML_SENTINEL 777777777</body></html>";
    const fetchImpl = vi.fn(
      async () =>
        new Response(responseBody, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const config = parseSinopacConfig({
      userId: "PRIVATE_USER_ID_SENTINEL",
      account: "PRIVATE_ACCOUNT_SENTINEL",
      password: "PRIVATE_PASSWORD_SENTINEL",
      sessionCookies: JSON.stringify([
        {
          name: "SESSION",
          value: "PRIVATE_COOKIE_SENTINEL",
          domain: "m.sinopac.com",
          expires: -1,
        },
      ]),
      protocol: SINOPAC_SESSION_PROTOCOL,
    });

    try {
      const connector = createSinopacConnector(undefined, fetchImpl);
      await expect(connector.sync(config)).rejects.toBeInstanceOf(
        SinopacVerificationRequiredError,
      );
      expect(info).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      info.mockRestore();
      warning.mockRestore();
    }
  });

  it.each([
    { kind: "連不上主機", url: "", status: 522, detail: "HTTP 522" },
    {
      kind: "轉址到拒絕連線頁",
      url: "https://m.sinopac.com/MMA8/mobile/html/errors/BAPP000000.html",
      status: 200,
      detail: "查詢序號 BAPP000000",
    },
  ])("$kind 時說明可能原因，不當成 session 失效", async (rejected) => {
    const response = new Response("<html><body>永豐銀行</body></html>", {
      status: rejected.status,
      headers: { "content-type": "text/html" },
    });
    Object.defineProperty(response, "url", { value: rejected.url });
    const connector = createSinopacConnector(undefined, async () => response);
    const error = await connector
      .sync(
        parseSinopacConfig({
          userId: "A000000000",
          sessionCookies: JSON.stringify([
            { name: "SESSION", value: "x", domain: "m.sinopac.com" },
          ]),
          protocol: SINOPAC_SESSION_PROTOCOL,
        }),
      )
      .catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(SinopacVerificationRequiredError);
    expect(String(error)).toContain("銀行可能暫停服務或限制境外連線");
    expect(String(error)).toContain(rejected.detail);
  });

  it.each([
    {
      kind: "拒絕連線頁",
      message:
        "Too many redirects.; https://m.sinopac.com/MMA8/mobile/html/errors/BAPP000000.html; https://m.sinopac.com/MMA8/mobile/html/errors/BAPP000000.html",
      detail: "查詢序號 BAPP000000",
    },
    {
      kind: "其他網址",
      message: "Too many redirects.; https://m.sinopac.com/a",
      detail: "不斷重新導向",
    },
  ])("在$kind 轉址迴圈時說明可能原因", async ({ message, detail }) => {
    const connector = createSinopacConnector(undefined, async () => {
      throw new TypeError(message);
    });
    const error = await connector
      .sync(
        parseSinopacConfig({
          userId: "A000000000",
          sessionCookies: JSON.stringify([
            { name: "SESSION", value: "x", domain: "m.sinopac.com" },
          ]),
          protocol: SINOPAC_SESSION_PROTOCOL,
        }),
      )
      .catch((reason: unknown) => reason);
    expect(error).not.toBeInstanceOf(SinopacVerificationRequiredError);
    expect(String(error)).toContain("銀行可能暫停服務或限制境外連線");
    expect(String(error)).toContain(detail);
    expect(String(error)).not.toMatch(/redirects|https:/);
  });

  it("在貸款 fetch 階段重新拋出驗證錯誤，不把已取回資料當成成功同步", async () => {
    const paths: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path === "/ws/bank/bankbal/ws_bankbal.ashx") {
        return new Response(
          JSON.stringify([{ Header: "SUCCESS", RecordCount: 0, SubInfo: [] }]),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/ws/card/cardqry/ws_cardsum.ashx") {
        return new Response(
          JSON.stringify([
            {
              Header: "SUCCESS",
              Message: "尚未持有本行信用卡",
              SubInfo: [],
            },
          ]),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (path === "/ws/bank/loan/ws_loanaccount.ashx") {
        return new Response("<html><body>m_login</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      throw new Error("unexpected synthetic endpoint");
    });
    const config = parseSinopacConfig({
      userId: "SYNTHETIC_USER_ID",
      account: "SYNTHETIC_ACCOUNT",
      password: "SYNTHETIC_PASSWORD",
      sessionCookies: JSON.stringify([
        {
          name: "SESSION",
          value: "SYNTHETIC_COOKIE",
          domain: "m.sinopac.com",
          expires: -1,
        },
      ]),
      protocol: SINOPAC_SESSION_PROTOCOL,
    });

    await expect(
      createSinopacConnector(undefined, fetchImpl).sync(config),
    ).rejects.toBeInstanceOf(SinopacVerificationRequiredError);
    expect(paths).toEqual([
      "/ws/bank/bankbal/ws_bankbal.ashx",
      "/ws/card/cardqry/ws_cardsum.ashx",
      "/ws/bank/loan/ws_loanaccount.ashx",
    ]);
  });
});
