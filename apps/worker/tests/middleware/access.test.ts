import { Buffer } from "node:buffer";
import { Hono } from "hono";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { accessMiddleware } from "../../src/middleware/access";
import { createMcpRoutes } from "../../src/features/mcp/route";
import type { AppBindings, Env } from "../../src/platform/env";

const issuer = "https://test-access.cloudflareaccess.com";
const audience = "synthetic-application";
const env = {
  TEAM_DOMAIN: issuer,
  POLICY_AUD: audience,
  LOCAL_DEV_MODE: "true",
} as Env;
let keys: CryptoKeyPair;
let jwk: JsonWebKey;
let rotatedKeys: CryptoKeyPair;
let rotatedJwk: JsonWebKey;

beforeAll(async () => {
  const algorithm = {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  };
  keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  rotatedKeys = await crypto.subtle.generateKey(algorithm, true, [
    "sign",
    "verify",
  ]);
  rotatedJwk = await crypto.subtle.exportKey("jwk", rotatedKeys.publicKey);
});
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ keys: [{ ...jwk, kid: "test-key" }] })),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function token(
  state: string,
  options?: {
    issuer?: string;
    kid?: string;
    privateKey?: CryptoKey;
  },
) {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", kid: options?.kid ?? "test-key" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: options?.issuer ?? issuer,
      aud: state === "wrong-audience" ? "other-application" : audience,
      email: "owner@example.com",
      exp: Math.floor(Date.now() / 1000) + (state === "expired" ? -60 : 3600),
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      options?.privateKey ?? keys.privateKey,
      new TextEncoder().encode(data),
    ),
  );
  if (state === "forged") signature[0] = signature[0]! ^ 1;
  return `${data}.${Buffer.from(signature).toString("base64url")}`;
}

function app() {
  const mutation = vi.fn();
  const api = new Hono<AppBindings>();
  api.use("*", accessMiddleware);
  api.post("/resource", (c) => {
    mutation();
    return c.json({ updated: true });
  });
  return { api, mutation };
}

describe("外部請求的授權邊界", () => {
  it.each(["valid", "missing", "expired", "wrong-audience", "forged"])(
    "%s JWT 僅在授權有效時執行寫入",
    async (state) => {
      const { api, mutation } = app();
      const response = await api.request(
        "https://example.com/resource",
        {
          method: "POST",
          headers:
            state === "missing"
              ? {}
              : { "Cf-Access-Jwt-Assertion": await token(state) },
        },
        env,
      );
      expect(response.status).toBe(state === "valid" ? 200 : 401);
      expect(mutation).toHaveBeenCalledTimes(state === "valid" ? 1 : 0);
      if (state !== "valid")
        expect(await response.json()).toMatchObject({
          error: { code: "UNAUTHORIZED" },
        });
    },
  );

  it("JWKS 請求帶有 AbortSignal，逾時中止時回 401", async () => {
    // 使用不同的 team domain，避開前面案例留下的 JWKS 快取。
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit): Promise<Response> => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    const { api, mutation } = app();
    const stalledDomain = "https://stalled-access.cloudflareaccess.com";
    const response = await api.request(
      "https://example.com/resource",
      {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": await token("valid", {
            issuer: stalledDomain,
          }),
        },
      },
      { ...env, TEAM_DOMAIN: stalledDomain },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(response.status).toBe(401);
    expect(mutation).not.toHaveBeenCalled();
  });

  it("JWKS 輪替遇到未知 kid 時在冷卻後自動重抓，冷卻內與無效 claims 不重複請求", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T00:00:00.000Z"));
    const rotationDomain = "https://rotation-access.cloudflareaccess.com";
    const rotationEnv = { ...env, TEAM_DOMAIN: rotationDomain };
    let currentKeys: Array<JsonWebKey & { kid: string }> = [
      { ...jwk, kid: "key-v1" },
    ];
    const fetchMock = vi.fn(async () => Response.json({ keys: currentKeys }));
    vi.stubGlobal("fetch", fetchMock);
    const { api, mutation } = app();

    // 1. 過期與錯誤 issuer 不會觸發 JWKS fetch。
    expect(
      (
        await api.request(
          "https://example.com/resource",
          {
            method: "POST",
            headers: {
              "Cf-Access-Jwt-Assertion": await token("expired", {
                issuer: rotationDomain,
                kid: "key-v1",
              }),
            },
          },
          rotationEnv,
        )
      ).status,
    ).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // 2. 首次有效請求抓取 key-v1 並快取。
    expect(
      (
        await api.request(
          "https://example.com/resource",
          {
            method: "POST",
            headers: {
              "Cf-Access-Jwt-Assertion": await token("valid", {
                issuer: rotationDomain,
                kid: "key-v1",
              }),
            },
          },
          rotationEnv,
        )
      ).status,
    ).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. 剛抓完 60 秒內出現未知 kid，受冷卻節流不重打上游。
    currentKeys = [{ ...rotatedJwk, kid: "key-v2" }];
    const rotatedToken = await token("valid", {
      issuer: rotationDomain,
      kid: "key-v2",
      privateKey: rotatedKeys.privateKey,
    });
    expect(
      (
        await api.request(
          "https://example.com/resource",
          {
            method: "POST",
            headers: { "Cf-Access-Jwt-Assertion": rotatedToken },
          },
          rotationEnv,
        )
      ).status,
    ).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. 過 60 秒冷卻（仍在 1 小時快取 TTL 內），自動強制重抓並驗過 key-v2。
    vi.advanceTimersByTime(60_000);
    expect(
      (
        await api.request(
          "https://example.com/resource",
          {
            method: "POST",
            headers: { "Cf-Access-Jwt-Assertion": rotatedToken },
          },
          rotationEnv,
        )
      ).status,
    ).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mutation).toHaveBeenCalledTimes(2);
  });

  it("等待 JWKS 期間若 JWT 已過期，驗簽後仍會拒絕請求", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T01:00:00.000Z"));
    const slowDomain = "https://slow-jwks-access.cloudflareaccess.com";
    const slowEnv = { ...env, TEAM_DOMAIN: slowDomain };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        // 模擬 JWKS 請求耗時 2 秒，跨過 token 原本剩餘的 1 秒效期。
        vi.advanceTimersByTime(2_000);
        return Response.json({ keys: [{ ...jwk, kid: "slow-key" }] });
      }),
    );

    const header = Buffer.from(
      JSON.stringify({ alg: "RS256", kid: "slow-key" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        iss: slowDomain,
        aud: audience,
        email: "owner@example.com",
        exp: Math.floor(Date.now() / 1000) + 1,
      }),
    ).toString("base64url");
    const data = `${header}.${payload}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keys.privateKey,
        new TextEncoder().encode(data),
      ),
    );
    const shortLivedToken = `${data}.${Buffer.from(signature).toString("base64url")}`;

    const { api, mutation } = app();
    const response = await api.request(
      "https://example.com/resource",
      {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": shortLivedToken },
      },
      slowEnv,
    );
    expect(response.status).toBe(401);
    expect(mutation).not.toHaveBeenCalled();
  });

  it("本機跳過登入必須明確啟用", async () => {
    const { api, mutation } = app();
    expect(
      (
        await api.request(
          "http://localhost/resource",
          { method: "POST" },
          { ...env, LOCAL_DEV_MODE: "false" },
        )
      ).status,
    ).toBe(401);
    expect(mutation).not.toHaveBeenCalled();
    expect(
      (await api.request("http://localhost/resource", { method: "POST" }, env))
        .status,
    ).toBe(200);
    expect(mutation).toHaveBeenCalledTimes(1);
  });
});

describe("MCP 端點的授權邊界", () => {
  async function callTool(
    headers: Record<string, string>,
    name = "whoami",
    args: Record<string, unknown> = {},
  ) {
    const { api, mutation } = app();
    // 與 src/index.ts 相同的掛載方式。
    const workerApp = new Hono<AppBindings>();
    workerApp.use("/mcp", accessMiddleware);
    workerApp.route("/mcp", createMcpRoutes(api));
    const response = await workerApp.request(
      "https://example.com/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      },
      { ...env, LOCAL_DEV_MODE: "false" },
    );
    return { response, mutation };
  }

  it.each(["missing", "expired", "wrong-audience", "forged"])(
    "%s JWT 無法呼叫 MCP 工具",
    async (state) => {
      const { response } = await callTool(
        state === "missing"
          ? {}
          : { "Cf-Access-Jwt-Assertion": await token(state) },
      );
      expect(response.status).toBe(401);
    },
  );

  it("有效 JWT 可以呼叫 whoami 並取得登入 email", async () => {
    const { response } = await callTool({
      "Cf-Access-Jwt-Assertion": await token("valid"),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("owner@example.com");
  });

  it("call_api 轉送 Access JWT，經 /api 再次驗證後執行寫入", async () => {
    const { response, mutation } = await callTool(
      { "Cf-Access-Jwt-Assertion": await token("valid") },
      "call_api",
      { method: "POST", path: "/resource", body: {} },
    );
    expect(response.status).toBe(200);
    const payload = await response.text();
    const dataLine = payload
      .split("\n")
      .find((line) => line.startsWith("data: "));
    const rpc = JSON.parse(dataLine ? dataLine.slice(6) : payload) as {
      result: {
        structuredContent: Record<string, unknown>;
        content: Array<{ type: string; text: string }>;
      };
    };
    expect(rpc.result.content).toEqual([
      { type: "text", text: JSON.stringify(rpc.result.structuredContent) },
    ]);
    expect(payload).toContain('"structuredContent":{');
    expect(payload).toContain('"status":200');
    expect(mutation).toHaveBeenCalledTimes(1);
  });

  it("query_api 只送出 GET，無法觸發寫入", async () => {
    const { response, mutation } = await callTool(
      { "Cf-Access-Jwt-Assertion": await token("valid") },
      "query_api",
      { method: "POST", path: "/resource", body: {} },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('\\"status\\":404');
    expect(mutation).not.toHaveBeenCalled();
  });
});
