import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFubonPayloads } from "../../../src/sources/fubon/connector";
import {
  FubonSyncReport,
  parseFubonConfig,
  parseFubonData,
} from "../../../src/sources/fubon/protocol";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("fubon card_member 同步", () => {
  afterEach(() => vi.restoreAllMocks());

  /** 簡化的網銀頁框：記錄被要求開啟的功能頁，並依路徑回傳卡片固定頁。 */
  function bankPage() {
    const origin = "https://ebank.taipeifubon.com.tw";
    const visited: string[] = [];
    const htmlByPath: Record<string, string> = {
      "/B2C/cccqu/cccqu002/CCCQU002_Home.faces": fixture(
        "card-payment-status.html",
      ),
      "/B2C/cccqu/cccqu003/CCCQU003_Home.faces": fixture("card-bill.html"),
      "/B2C/cccqu/cccqu004/CCCQU004_Home.faces": fixture("card-unbilled.html"),
    };
    let contentUrl = `${origin}/B2C/cgequ/cgequ001/CGEQU001_Home.faces`;
    const host = {
      evaluate: async (_fn: unknown, _name: string, nextUrl: string) => {
        visited.push(new URL(nextUrl).pathname);
        contentUrl = nextUrl;
        return true;
      },
    };
    const mainFrame = {
      url: () => origin,
      name: () => "",
      parentFrame: () => null,
      evaluate: async () => ({}),
    };
    const content = {
      url: () => contentUrl,
      name: () => "txnFrame",
      parentFrame: () => host,
      // 依呼叫內容回應：就緒檢查、拒絕提示、輸出 HTML、其餘（標記過期、選單連結）。
      evaluate: async (fn: (...args: unknown[]) => unknown) => {
        const source = String(fn);
        if (source.includes("readyState")) {
          return { ready: true, stale: false, marker: true };
        }
        if (source.includes("outerHTML")) {
          return htmlByPath[new URL(contentUrl).pathname] ?? "<html></html>";
        }
        if (source.includes("deny")) return "";
        return {};
      },
    };
    const page = {
      url: () => origin,
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, content],
    };
    return { page: page as never, visited };
  }

  it("不開啟任何存款頁，存款類別不計失敗，資料可正常正規化", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { page, visited } = bankPage();
    const report = new FubonSyncReport();
    const payloads = await fetchFubonPayloads(
      page,
      report,
      parseFubonConfig({ loginMode: "card_member" }),
    );
    expect(visited.length).toBeGreaterThan(0);
    expect(visited.some((path) => /cccqu/.test(path))).toBe(true);
    expect(visited.some((path) => /cboqu|cdsqu/.test(path))).toBe(false);
    expect(payloads.depositOverviewHtml).toBeUndefined();
    expect(payloads.depositTransactions).toEqual([]);

    const categories = report.summary().categories;
    for (const key of [
      "twdDeposits",
      "foreignDeposits",
      "twdTransactions",
    ] as const) {
      expect(categories[key].failed).toBe(0);
    }
    const data = parseFubonData(payloads, new Date(), report);
    expect(data.bankAccounts.every((a) => a.accountType === "credit")).toBe(
      true,
    );
    expect(data.bankAccounts.length).toBeGreaterThan(0);
  });
});
