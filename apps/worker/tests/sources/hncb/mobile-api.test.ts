import forge from "node-forge";
import { describe, expect, it, vi } from "vitest";

import {
  HncbConnectionError,
  HncbCredentialRejectedError,
  HncbSessionExpiredError,
  HncbVerificationRequiredError,
  createHncbApiConnector,
  decryptHncbIxteinData,
  encryptHncbIxteinData,
  encryptHncbPcode,
  hncbMd5Checksum,
  prepareHncbApiCaptcha,
  type HncbFetch,
} from "../../../src/sources/hncb/mobile-api";
import type { HncbConfig } from "../../../src/sources/hncb/protocol";

const FIX_NUMBER_S = "0123456789abcdef0123456789abcdef";
const ACCESS_TOKEN = "test-access-token-private";
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const FALLBACK_MODULUS =
  "BBE5EAD6223753536B781BD32432B98684A39088D92B2F7D40A253B6F7B82EAB3FCC102BC29CA11847EF40E82836291B7051C47E1852C943E8E06043454A4F959DAA0421A7237C197DFB28B1C31133C178CDA92EA3C4BD05FDAA1F5F48C17C8160013DCC3B851F8C3B393FA7D75FFC327F399FA86EC0441029570305FC2FE2F1";

const config: HncbConfig = {
  userId: "A123456789",
  account: "testuser",
  password: "Test1234",
  deviceCode: "11111111-2222-4333-8444-555555555555",
  randomNumber: "66666666-7777-4888-8999-aaaaaaaaaaaa",
};

type JsonRecord = Record<string, unknown>;

type AdapterRequest = {
  path: string;
  envelope: JsonRecord;
  headers: Headers;
};

type FakeServerOptions = {
  captchaOrgStrings?: Array<string | undefined>;
  captchaImgString?: string;
  onAdapter?: (
    path: string,
    envelope: JsonRecord,
    count: number,
  ) => JsonRecord | undefined;
};

/** 以真實 Ixtein 加解密模擬 server，驗證 client 信封／checksum／token 鏈。 */
function createFakeHncbServer(options: FakeServerOptions = {}) {
  const requests: AdapterRequest[] = [];
  const rawRequests: Array<{ url: string; init?: RequestInit }> = [];
  const pathCounts = new Map<string, number>();
  let rotation = 0;
  let prepareCount = 0;

  const fetcher: HncbFetch = async (input, init) => {
    const url = String(input);
    rawRequests.push({ url, init });
    if (url.includes("/oauth/token")) {
      const parsed = new URL(url);
      expect(parsed.searchParams.get("grant_type")).toBe("client_credentials");
      expect(parsed.searchParams.get("client_id")).toBe("ebank");
      expect(parsed.searchParams.get("client_secret")).toHaveLength(32);
      return Response.json({
        access_token: ACCESS_TOKEN,
        token_type: "bearer",
        expires_in: 18000,
      });
    }
    if (url.endsWith("/main/init")) {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
      const body = JSON.parse(String(init?.body)) as JsonRecord;
      expect(body.application).toBe("ebank");
      expect(body.deviceCode).toBe(config.deviceCode);
      expect(body.randomNumber).toBe(config.randomNumber);
      return Response.json({
        statusCode: "0000",
        clientParameter: { enableChecksum: "Y", enableEncrypt: "Y" },
        fixNumberS: FIX_NUMBER_S,
      });
    }
    const marker = "/adapters/ebank/txns";
    const index = url.indexOf(marker);
    if (index < 0) throw new Error(`unexpected request: ${url}`);
    const path = url.slice(index + marker.length);
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(headers.get("devicecode")).toBe(config.deviceCode);
    const body = JSON.parse(String(init?.body)) as JsonRecord;
    expect(body.random).toBe(config.randomNumber);
    const plain = aesDecrypt(String(body.data));
    expect(headers.get("checksum")).toBe(md5(plain));
    const envelope = JSON.parse(plain) as JsonRecord;
    expect(envelope.sessionId).toBe(headers.get("x-auth-token"));
    expect(envelope.deviceUKey).toBe(config.deviceCode);
    expect(envelope.fromSys).toBe("NMB");
    const segments = path.split("/").filter(Boolean);
    expect(envelope.pageId).toBe(segments[1]);
    expect(envelope.pageNo).toBe(segments[2]);
    requests.push({ path, envelope, headers });
    const count = (pathCounts.get(path) ?? 0) + 1;
    pathCounts.set(path, count);

    let responseEnvelope: JsonRecord = {
      code: "0000",
      rsData: defaultRsData(path, envelope.rqData as JsonRecord),
    };
    if (path === "/mhm/mhmot001/homelogin") {
      const orgStrings = options.captchaOrgStrings ?? ["1234"];
      const orgString =
        orgStrings[Math.min(prepareCount, orgStrings.length - 1)];
      prepareCount += 1;
      responseEnvelope = {
        code: "0000",
        rsData: {
          captchaImgString: options.captchaImgString ?? PNG_BASE64,
          ...(orgString ? { captchaOrgString: orgString } : {}),
        },
      };
    }
    const override = options.onAdapter?.(path, envelope, count);
    if (override) responseEnvelope = override;
    rotation += 1;
    responseEnvelope = {
      ...responseEnvelope,
      token: `txn-token-${rotation}`,
    };
    return Response.json(
      {
        rsData: aesEncrypt(
          forge.util.encode64(
            forge.util.encodeUtf8(JSON.stringify(responseEnvelope)),
          ),
        ),
      },
      { headers: { "x-auth-token": `session-pk-${rotation}` } },
    );
  };

  return { fetcher, requests, rawRequests, pathCounts };
}

function defaultRsData(path: string, rqData: JsonRecord): JsonRecord {
  switch (path) {
    case "/mhm/mhmot001/home":
      return {
        icipherToken: { modulus: FALLBACK_MODULUS, exponent: "03" },
        blackList: 0,
      };
    case "/mcc/mccqu003/querybill":
      // App 首查 currentBill:true 不帶年月；當期帳單為 2026/11。
      return {
        billData: {
          billType: "1",
          billYear: rqData.currentBill === true ? 2026 : rqData.billYear,
          billMonth: rqData.currentBill === true ? 11 : rqData.billMonth,
        },
      };
    case "/mhm/mhmot001/login":
    case "/mhm/mhmot001/doublelogin":
    case "/mhm/mhmot001/agreementlogin":
      return { loginRs: { success: true }, actionId: "1" };
    default:
      return { marker: path };
  }
}

function aesEncrypt(plain: string): string {
  const cipher = forge.cipher.createCipher("AES-ECB", FIX_NUMBER_S);
  cipher.start({ iv: "" });
  cipher.update(forge.util.createBuffer(plain, "utf8"));
  if (!cipher.finish()) throw new Error("encrypt failed");
  return forge.util.encode64(cipher.output.getBytes());
}

function aesDecrypt(data: string): string {
  const decipher = forge.cipher.createDecipher("AES-ECB", FIX_NUMBER_S);
  decipher.start({ iv: "" });
  decipher.update(forge.util.createBuffer(forge.util.decode64(data)));
  if (!decipher.finish()) throw new Error("decrypt failed");
  return decipher.output.toString();
}

function md5(value: string): string {
  return forge.md.md5.create().update(value, "utf8").digest().toHex();
}

function loginRequests(server: ReturnType<typeof createFakeHncbServer>) {
  return server.requests.filter((request) => request.path.endsWith("/login"));
}

describe("華南 Ixtein 信封加密向量", () => {
  it("checksum 與 AES-ECB 符合規格範例", () => {
    const plain =
      '{"sessionId":"00000000-0000-4000-8000-000000000001","rqData":{}}';
    expect(hncbMd5Checksum(plain)).toBe("0c943ffdfb88d00d485e3e45b2f21ccf");
    expect(encryptHncbIxteinData(plain, FIX_NUMBER_S)).toBe(
      "C8wgC/z/JBJSknmgy37lH+dpk7l3OhixxJSQHlQFUoqXub/BTt/vS0wPJP+bK5m+j6fULas2xY1udNV24nBObYqjYkH96N8FTcMlxsaVuJ4=",
    );
  });

  it("回應解密多一層 Base64", () => {
    const envelope = JSON.stringify({ code: "0000", rsData: { ok: true } });
    const cipherText = aesEncrypt(
      forge.util.encode64(forge.util.encodeUtf8(envelope)),
    );
    expect(decryptHncbIxteinData(cipherText, FIX_NUMBER_S)).toBe(envelope);
  });
});

describe("華南 E2E pcode 向量", () => {
  const cipher = { modulus: FALLBACK_MODULUS, exponent: "03" };

  it("8 碼密碼符合規格向量", () => {
    expect(
      encryptHncbPcode("A123456789", "Test1234", cipher, "Ab3dEf7Hi9Kl2Mn4"),
    ).toBe(
      "A123456789      /051D603D12D5A002382C8B3F4E815228/31B6F96D5E477919//4e4794bf25a95b6f977516e814232bb137926b08c903d2f82c901a2d667b5aba2325b1d193107a9e36d19b8a400b820e3ee6b12b9f70f396deeefdecad437087bddebbfac86eca1429815c2cc29d0155acaf66729bf9ed3b291f034cf0e70b26d7bd12e8069eede9a9f88e65ed48adf6d749fb8c62bcb2a29cd764f93e4729770000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    );
  });

  it("12 碼密碼第二段符合規格向量", () => {
    const pcode = encryptHncbPcode(
      "A123456789",
      "Test12345678",
      cipher,
      "Ab3dEf7Hi9Kl2Mn4",
    );
    expect(pcode.split("/")[3]).toBe("9FF8128E4F6AE16A");
  });
});

describe("華南 App API 登入與抓取", () => {
  it("oauth → init → captcha 明文登入 → 串行抓取資料", async () => {
    const server = createFakeHncbServer();
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);

    expect(result.records).toEqual([]);
    expect(result.payloads.depositHome?.marker).toBe("/mtx/mtxqu001/home");
    expect(result.payloads.foreignDepositHome?.marker).toBe(
      "/mfx/mfxqu001/home",
    );
    expect(result.payloads.unbilled?.marker).toBe("/mcc/mccqu004/querybill");
    expect(result.payloads.bills).toHaveLength(3);
    expect(result.payloads.loanHome?.marker).toBe("/mln/mlnqu002/home");
    expect(JSON.parse(result.cursor ?? "{}").syncedAt).toBeTruthy();

    const paths = server.requests.map((request) => request.path);
    expect(paths.slice(0, 4)).toEqual([
      "/mhm/mhmot001/home",
      "/mhm/mhmot001/homelogin",
      "/mhm/mhmot001/login",
      "/mhm/mhmqu001/home",
    ]);
    const billRequests = server.requests.filter(
      (request) => request.path === "/mcc/mccqu003/querybill",
    );
    // 首查比照 App：currentBill:true 不帶年月；之後往回查前兩期。
    expect(billRequests[0].envelope.rqData).toEqual({
      billType: "1",
      currentBill: true,
    });
    expect(
      billRequests.slice(1).map((request) => {
        const rqData = request.envelope.rqData as JsonRecord;
        return `${String(rqData.billYear)}-${String(rqData.billMonth)}`;
      }),
    ).toEqual(["2026-10", "2026-9"]);
    expect((billRequests[1].envelope.rqData as JsonRecord).fullQuery).toBe(
      false,
    );
    // App 選月清單的年月為數值型。
    expect(
      typeof (billRequests[1].envelope.rqData as JsonRecord).billYear,
    ).toBe("number");
    expect(
      typeof (billRequests[1].envelope.rqData as JsonRecord).billMonth,
    ).toBe("number");

    const login = loginRequests(server)[0];
    expect(login.envelope.token).toBe("#");
    const rqData = login.envelope.rqData as JsonRecord;
    expect(rqData.authType).toBe("0");
    expect(rqData.loginType).toBe(1);
    expect(rqData.userId).toBe("A123456789");
    expect(rqData.userName).toBe("testuser");
    expect(rqData.appVersion).toBe("0202643600");
    expect(rqData.captcha).toBe("1234");
    expect(String(rqData.pcode).split("/")).toHaveLength(5);

    // x-auth-token 輪替：第二次呼叫帶第一次回應下發的值。
    expect(server.requests[1].headers.get("x-auth-token")).toBe("session-pk-1");
    // txnToken 鏈：homelogin 信封 token 為 home 回應下發的值。
    expect(server.requests[1].envelope.token).toBe("txn-token-1");

    // 同步完成後比照 App doLogout：async 呼叫 mhmot002/home，空 rqData。
    const last = server.requests[server.requests.length - 1];
    expect(last.path).toBe("/mhm/mhmot002/home");
    expect(last.envelope.token).toBe("#");
    expect(last.envelope.rqData).toEqual({});
    expect(
      server.requests.filter(
        (request) => request.path === "/mhm/mhmot002/home",
      ),
    ).toHaveLength(1);
  });

  it("抓取失敗仍登出，原錯誤照常拋出", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mtx/mtxqu001/home") {
          return { code: "SYS9999", desc: "系統忙碌", rsData: {} };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    await expect(connector.sync(config)).rejects.toBeInstanceOf(
      HncbConnectionError,
    );
    const paths = server.requests.map((request) => request.path);
    expect(paths[paths.length - 1]).toBe("/mhm/mhmot002/home");
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("登出失敗不影響同步結果", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot002/home") {
          throw new Error("logout network failure");
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.depositHome?.marker).toBe("/mtx/mtxqu001/home");
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("登入未成功不呼叫登出", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot001/login") {
          return {
            code: "0000",
            rsData: {
              loginRs: { success: false, errorCode: "666" },
              actionId: "0",
            },
          };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    await expect(connector.sync(config)).rejects.toBeInstanceOf(
      HncbCredentialRejectedError,
    );
    expect(
      server.requests.some((request) => request.path === "/mhm/mhmot002/home"),
    ).toBe(false);
  });

  it("同步取消訊號已取消時不啟動任何銀行請求", async () => {
    const server = createFakeHncbServer();
    const connector = createHncbApiConnector(server.fetcher);
    const controller = new AbortController();
    controller.abort();
    await expect(
      connector.sync(config, undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(server.requests).toHaveLength(0);
  });

  it("單月帳單 VAL0014 略過該期，不中斷同步", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path, envelope) => {
        if (path === "/mcc/mccqu003/querybill") {
          const rqData = envelope.rqData as JsonRecord;
          if (rqData.billMonth === 10) {
            return { code: "VAL0014", desc: "查無此期帳單", rsData: {} };
          }
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.bills).toHaveLength(2);
    expect(result.payloads.loanHome?.marker).toBe("/mln/mlnqu002/home");
  });

  it.each(["VAL0014", "VAL0022"])(
    "當期首查 %s 視為無帳單，不中斷同步且存款照常取得",
    async (code) => {
      const server = createFakeHncbServer({
        onAdapter: (path, envelope) => {
          if (path === "/mcc/mccqu003/querybill") {
            const rqData = envelope.rqData as JsonRecord;
            if (rqData.currentBill === true) {
              return { code, desc: "查無此期帳單", rsData: {} };
            }
          }
          return undefined;
        },
      });
      const connector = createHncbApiConnector(server.fetcher);
      const result = await connector.sync(config);
      expect(result.payloads.bills).toEqual([]);
      expect(result.payloads.depositHome).toBeTruthy();
      expect(result.payloads.loanHome?.marker).toBe("/mln/mlnqu002/home");
    },
  );

  it("SYS0006 session 失效屬一般連線失敗，不需使用者處理", () => {
    const error = new HncbSessionExpiredError("session 失效", "SYS0006");
    expect(error).toBeInstanceOf(HncbConnectionError);
    expect(error).not.toBeInstanceOf(HncbVerificationRequiredError);
    expect(error.toSyncError()).toEqual({
      status: 502,
      code: "HNCB_CONNECTION_FAILED",
    });
    expect(error.toSyncError().needsUserAction).toBeUndefined();
  });

  it("帳單逐月 SYS0006 保留已抓帳單完成同步，不中斷", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path, envelope) => {
        if (path === "/mcc/mccqu003/querybill") {
          const rqData = envelope.rqData as JsonRecord;
          if (rqData.billMonth === 10) {
            return { code: "SYS0006", desc: "session expired", rsData: {} };
          }
        }
        if (path === "/mln/mlnqu002/home") {
          return { code: "SYS0006", desc: "session expired", rsData: {} };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher, undefined, {
      sleep: async () => {},
    });
    const result = await connector.sync(config);
    // 當期帳單保留，重試三次仍失效後不再查更早月份；貸款 optional 略過。
    expect(result.payloads.bills).toHaveLength(1);
    expect(result.payloads.loanHome).toBeUndefined();
    expect(
      server.requests.filter(
        (request) => request.path === "/mcc/mccqu003/querybill",
      ),
    ).toHaveLength(5);
    expect(
      server.requests.some((request) => request.path === "/mhm/mhmot002/home"),
    ).toBe(true);
  });

  it("當期帳單 SYS0006 等待後重試，恢復後取得完整三期", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path, _envelope, count) =>
        path === "/mcc/mccqu003/querybill" && count <= 2
          ? { code: "SYS0006", desc: "session expired", rsData: {} }
          : undefined,
    });
    const delays: number[] = [];
    const connector = createHncbApiConnector(server.fetcher, undefined, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const result = await connector.sync(config);
    expect(result.payloads.bills).toHaveLength(3);
    expect(delays).toEqual([1_500, 3_000]);
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("登入後連續 SYS0006（含首頁刷新失效）逐次拉長等待，恢復後完成同步，不重新登入", async () => {
    const expired = { code: "SYS0006", desc: "session expired", rsData: {} };
    const server = createFakeHncbServer({
      onAdapter: (path, _envelope, count) => {
        // 首頁：第 1～3 次失效；第 5 次是存款重試前的刷新，也失效一次。
        if (path === "/mhm/mhmqu001/home" && (count <= 3 || count === 5)) {
          return expired;
        }
        if (path === "/mtx/mtxqu001/home" && count === 1) return expired;
        return undefined;
      },
    });
    const delays: number[] = [];
    const connector = createHncbApiConnector(server.fetcher, undefined, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    expect(delays).toEqual([1_500, 3_000, 5_000, 1_500, 3_000]);
    expect(server.pathCounts.get("/mhm/mhmqu001/home")).toBe(6);
    expect(server.pathCounts.get("/mtx/mtxqu001/home")).toBe(2);
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("登入後 SYS0006 重試三次仍失效才回報，登入只送一次並登出", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) =>
        path === "/mhm/mhmqu001/home"
          ? { code: "SYS0006", desc: "session expired", rsData: {} }
          : undefined,
    });
    const connector = createHncbApiConnector(server.fetcher, undefined, {
      sleep: async () => {},
    });
    await expect(connector.sync(config)).rejects.toBeInstanceOf(
      HncbSessionExpiredError,
    );
    expect(server.pathCounts.get("/mhm/mhmqu001/home")).toBe(4);
    expect(server.pathCounts.get("/mhm/mhmot002/home")).toBe(1);
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("登入前 SYS0042 重新握手一次，登入只送一次", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path, _envelope, count) => {
        if (path === "/mhm/mhmot001/homelogin" && count === 1) {
          return { code: "SYS0042", desc: "session timeout", rsData: {} };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    expect(server.pathCounts.get("/mhm/mhmot001/homelogin")).toBe(2);
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("登入前 SYS0042 連續兩次，第三次握手成功，登入只送一次", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path, _envelope, count) => {
        if (path === "/mhm/mhmot001/homelogin" && count <= 2) {
          return { code: "SYS0042", desc: "session timeout", rsData: {} };
        }
        return undefined;
      },
    });
    const delays: number[] = [];
    const connector = createHncbApiConnector(server.fetcher, undefined, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    expect(server.pathCounts.get("/mhm/mhmot001/homelogin")).toBe(3);
    expect(loginRequests(server)).toHaveLength(1);
    expect(delays).toEqual([1_000, 2_000]);
  });

  it("登入前 SYS0042 三次仍失敗不送登入", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot001/homelogin") {
          return { code: "SYS0042", desc: "session timeout", rsData: {} };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher, undefined, {
      sleep: async () => {},
    });
    await expect(connector.sync(config)).rejects.toBeInstanceOf(
      HncbConnectionError,
    );
    expect(server.pathCounts.get("/mhm/mhmot001/homelogin")).toBe(3);
    expect(loginRequests(server)).toHaveLength(0);
  });

  it("明文驗證碼被拒後下一輪改走 OCR，並記錄來源不記值", async () => {
    const server = createFakeHncbServer({
      captchaOrgStrings: ["1111", "2222"],
      onAdapter: (path, _envelope, count) => {
        if (path === "/mhm/mhmot001/login" && count === 1) {
          return {
            code: "COM0004",
            desc: "驗證碼錯誤",
            errorField: { captcha: "not same" },
            rsData: {},
          };
        }
        return undefined;
      },
    });
    const recognize = vi.fn(async () => "3333");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const connector = createHncbApiConnector(server.fetcher, recognize);
      const result = await connector.sync(config);
      expect(result.payloads.depositHome).toBeTruthy();
      expect(recognize).toHaveBeenCalledTimes(1);
      const logins = loginRequests(server);
      expect(logins).toHaveLength(2);
      expect((logins[0].envelope.rqData as JsonRecord).captcha).toBe("1111");
      // 第二輪不用明文 2222，改用 OCR 結果。
      expect((logins[1].envelope.rqData as JsonRecord).captcha).toBe("3333");
      const logs = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logs).toContain('"source":"org_string"');
      expect(logs).toContain('"source":"ocr"');
      expect(logs).not.toContain("1111");
      expect(logs).not.toContain("3333");
    } finally {
      warn.mockRestore();
    }
  });

  it("驗證碼錯誤換圖重試，成功後停止", async () => {
    const server = createFakeHncbServer({
      captchaOrgStrings: ["1111", "2222"],
      onAdapter: (path, _envelope, count) => {
        if (path === "/mhm/mhmot001/login" && count === 1) {
          return {
            code: "9999",
            desc: "驗證碼錯誤",
            errorField: { captcha: "not same" },
            rsData: {},
          };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    const logins = loginRequests(server);
    expect(logins).toHaveLength(2);
    expect((logins[0].envelope.rqData as JsonRecord).captcha).toBe("1111");
    expect((logins[1].envelope.rqData as JsonRecord).captcha).toBe("2222");
  });

  it("帳密錯誤不重試", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot001/login") {
          return {
            code: "0000",
            rsData: {
              loginRs: { success: false, errorCode: "666" },
              actionId: "0",
            },
          };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    await expect(connector.sync(config)).rejects.toBeInstanceOf(
      HncbCredentialRejectedError,
    );
    expect(loginRequests(server)).toHaveLength(1);
  });

  it("actionId 9 自動 doublelogin 一次", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot001/login") {
          return {
            code: "0000",
            rsData: { loginRs: { success: true }, actionId: "9" },
          };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    const doubleLogins = server.requests.filter(
      (request) => request.path === "/mhm/mhmot001/doublelogin",
    );
    expect(doubleLogins).toHaveLength(1);
    expect(doubleLogins[0].envelope.token).toBe("#");
  });

  it("actionId 2 自動 agreementlogin 一次", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot001/login") {
          return {
            code: "0000",
            rsData: { loginRs: { success: true }, actionId: "2" },
          };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    await connector.sync(config);
    const agreements = server.requests.filter(
      (request) => request.path === "/mhm/mhmot001/agreementlogin",
    );
    expect(agreements).toHaveLength(1);
    expect((agreements[0].envelope.rqData as JsonRecord).agree).toBe("Y");
  });

  it("actionId 10 先略過 onboarding 再查資料", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mhm/mhmot001/login") {
          return {
            code: "0000",
            rsData: { loginRs: { success: true }, actionId: "10" },
          };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    const paths = server.requests.map((request) => request.path);
    const loginIndex = paths.indexOf("/mhm/mhmot001/login");
    // 只走 nexttime 後直接查資料，不呼叫推播註冊端點。
    expect(paths.slice(loginIndex + 1, loginIndex + 4)).toEqual([
      "/mhm/mhmot004/home",
      "/mhm/mhmot004/nexttime",
      "/mhm/mhmqu001/home",
    ]);
    expect(paths).not.toContain("/mhm/mhmot004/pushnotificationsetting");
    expect(paths).not.toContain("/mhm/mhmot004/pushnotificationresult");
    const nextTime = server.requests.filter(
      (request) => request.path === "/mhm/mhmot004/nexttime",
    )[0];
    expect(nextTime.envelope.token).toBe("#");
  });

  it("無 captcha 明文時走 OCR，格式不符換圖不送登入", async () => {
    const server = createFakeHncbServer({ captchaOrgStrings: [undefined] });
    const answers = ["not-digits", "9876"];
    const recognize = vi.fn(async () => answers.shift() ?? "9876");
    const connector = createHncbApiConnector(server.fetcher, recognize);
    await connector.sync(config);
    expect(recognize).toHaveBeenCalledTimes(2);
    const logins = loginRequests(server);
    expect(logins).toHaveLength(1);
    expect((logins[0].envelope.rqData as JsonRecord).captcha).toBe("9876");
  });

  it("人工 pendingSession 只送一次登入", async () => {
    const server = createFakeHncbServer();
    const prepared = await prepareHncbApiCaptcha(config, server.fetcher);
    expect(prepared.captchaImage.startsWith("data:image/png;base64,")).toBe(
      true,
    );
    const oauthCount = server.rawRequests.filter((request) =>
      request.url.includes("/oauth/token"),
    ).length;
    const connector = createHncbApiConnector(server.fetcher);
    await connector.sync({
      ...config,
      pendingSession: prepared.pendingSession,
      pendingSessionExpiresAt: prepared.pendingSessionExpiresAt,
      captcha: "5555",
    });
    expect(loginRequests(server)).toHaveLength(1);
    expect(
      (loginRequests(server)[0].envelope.rqData as JsonRecord).captcha,
    ).toBe("5555");
    expect(
      server.rawRequests.filter((request) =>
        request.url.includes("/oauth/token"),
      ).length,
    ).toBe(oauthCount);
  });

  it("附加資料失敗略過外幣與貸款，核心資料保留", async () => {
    const server = createFakeHncbServer({
      onAdapter: (path) => {
        if (path === "/mfx/mfxqu001/home" || path === "/mln/mlnqu002/home") {
          return { code: "9999", desc: "系統忙碌", rsData: {} };
        }
        return undefined;
      },
    });
    const connector = createHncbApiConnector(server.fetcher);
    const result = await connector.sync(config);
    expect(result.payloads.depositHome).toBeTruthy();
    expect(result.payloads.foreignDepositHome).toBeUndefined();
    expect(result.payloads.loanHome).toBeUndefined();
  });
});

describe("華南 captcha 圖片格式", () => {
  it("支援 data URL 與 mime 前綴", async () => {
    for (const captchaImgString of [
      `data:image/png;base64,${PNG_BASE64}`,
      `image/png;base64,${PNG_BASE64}`,
      PNG_BASE64,
    ]) {
      const server = createFakeHncbServer({ captchaImgString });
      const prepared = await prepareHncbApiCaptcha(config, server.fetcher);
      expect(prepared.captchaImage).toBe(`data:image/png;base64,${PNG_BASE64}`);
    }
  });

  it("無法解析時丟 ConnectionError", async () => {
    const server = createFakeHncbServer({
      captchaImgString: "https://example.invalid/captcha.png",
    });
    await expect(
      prepareHncbApiCaptcha(config, server.fetcher),
    ).rejects.toBeInstanceOf(HncbConnectionError);
  });
});

describe("華南 log 與錯誤不含私密值", () => {
  it("登入失敗訊息與 log 不外洩帳密、token、完整帳號", async () => {
    const privateValues = [
      "A123456789",
      "testuser",
      "Test1234",
      ACCESS_TOKEN,
      FIX_NUMBER_S,
      "0081234567890123",
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const server = createFakeHncbServer({
        onAdapter: (path) => {
          if (path === "/mhm/mhmot001/login") {
            return {
              code: "0000",
              rsData: {
                loginRs: {
                  success: false,
                  errorCode: "U861",
                  errorDesc: `帳號 0081234567890123 密碼 Test1234 錯誤`,
                },
              },
            };
          }
          return undefined;
        },
      });
      const connector = createHncbApiConnector(server.fetcher);
      const error = await connector.sync(config).catch((caught) => caught);
      expect(error).toBeInstanceOf(HncbCredentialRejectedError);
      const logs = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      for (const value of privateValues) {
        expect(logs).not.toContain(value);
        expect(String(error.message)).not.toContain(value);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
