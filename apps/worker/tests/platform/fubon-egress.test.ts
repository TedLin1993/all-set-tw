import { describe, expect, it, vi } from "vitest";
import {
  FUBON_STATIC_CACHE_HEADER,
  createFubonStaticCache,
  isFubonEgressUrl,
  proxyFubonEgress,
} from "../../src/platform/fubon-egress";

const bankUrl =
  "https://ebank.taipeifubon.com.tw/B2C/cmfqu/cmfqu021/CMFQU021_Home.faces";

describe("台北富邦網銀代發出口", () => {
  it("只轉送網銀 host 的 GET／POST，且不跟隨轉址", async () => {
    const outbound = vi.fn(async (_request: Request) => new Response("ok"));

    const get = await proxyFubonEgress(new Request(bankUrl), outbound);
    const post = await proxyFubonEgress(
      new Request(bankUrl, { method: "POST", body: "a=1" }),
      outbound,
    );
    const otherHost = await proxyFubonEgress(
      new Request("https://ccdp.fubon.com/session.json"),
      outbound,
    );
    const lookalike = await proxyFubonEgress(
      new Request("https://ebank.taipeifubon.com.tw.example.com/B2C/"),
      outbound,
    );
    const plainHttp = await proxyFubonEgress(
      new Request("http://ebank.taipeifubon.com.tw/B2C/"),
      outbound,
    );
    const wrongMethod = await proxyFubonEgress(
      new Request(bankUrl, { method: "PUT", body: "x" }),
      outbound,
    );

    expect(get.status).toBe(200);
    expect(post.status).toBe(200);
    expect(otherHost.status).toBe(403);
    expect(lookalike.status).toBe(403);
    expect(plainHttp.status).toBe(403);
    expect(wrongMethod.status).toBe(403);
    expect(outbound).toHaveBeenCalledTimes(2);
    const forwarded = outbound.mock.calls[1]![0];
    expect(forwarded.method).toBe("POST");
    expect(forwarded.redirect).toBe("manual");
    expect(await forwarded.text()).toBe("a=1");
  });

  it("拒絕非預設埠與含帳密的網址", () => {
    expect(isFubonEgressUrl("https://ebank.taipeifubon.com.tw:8443/B2C/")).toBe(
      false,
    );
    expect(isFubonEgressUrl("https://u:p@ebank.taipeifubon.com.tw/B2C/")).toBe(
      false,
    );
    expect(isFubonEgressUrl(bankUrl)).toBe(true);
  });

  describe("靜態資源快取（Durable Object 儲存）", () => {
    const scriptUrl =
      "https://ebank.taipeifubon.com.tw/B2C/inc/js/common.js?v=1";
    function fakeStorage() {
      const map = new Map<string, unknown>();
      return {
        map,
        storage: {
          get: vi.fn(async (key: string) => map.get(key)),
          put: vi.fn(async (key: string, value: unknown) => {
            map.set(key, value);
          }),
          delete: vi.fn(async (keys: string | string[]) => {
            for (const key of Array.isArray(keys) ? keys : [keys])
              map.delete(key);
            return true;
          }),
          list: vi.fn(async ({ prefix }: { prefix: string }) => {
            return new Map([...map].filter(([key]) => key.startsWith(prefix)));
          }),
        } as unknown as DurableObjectStorage,
      };
    }
    const script = (headers: Record<string, string> = {}) =>
      new Response("console.log(1)", {
        status: 200,
        headers: {
          "content-type": "application/javascript",
          "content-encoding": "gzip",
          ...headers,
        },
      });

    it("不快取頁面、POST、帶 Set-Cookie、no-store／private 或非 200 的回應", async () => {
      const cases: Array<[Request, Response]> = [
        [
          new Request(bankUrl),
          new Response("<html>", { headers: { "content-type": "text/html" } }),
        ],
        [new Request(scriptUrl, { method: "POST", body: "a" }), script()],
        [new Request(scriptUrl), script({ "set-cookie": "a=b" })],
        [new Request(scriptUrl), script({ "cache-control": "no-store" })],
        [new Request(scriptUrl), script({ "cache-control": "private" })],
        [
          new Request(scriptUrl),
          new Response("", {
            status: 404,
            headers: { "content-type": "application/javascript" },
          }),
        ],
        [
          new Request(scriptUrl),
          new Response("<html>login</html>", {
            headers: { "content-type": "text/html" },
          }),
        ],
      ];
      for (const [request, response] of cases) {
        const { storage, map } = fakeStorage();
        const cache = createFubonStaticCache(storage);
        const result = await proxyFubonEgress(
          request,
          async () => response,
          cache,
        );
        expect(result.headers.get(FUBON_STATIC_CACHE_HEADER)).toBeNull();
        expect(map.size).toBe(0);
      }
    });
  });
});
