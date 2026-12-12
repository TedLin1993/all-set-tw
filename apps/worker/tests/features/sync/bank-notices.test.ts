import { afterEach, expect, it, vi } from "vitest";
import {
  bankNoticePages,
  canCheckBankNotice,
  connectorList,
  type NoticeBank,
} from "@taiwan-fin-hub/shared";
import { matchMaintenance } from "../../../src/features/sync/notices/maintenance";
import { parseAnnouncements } from "../../../src/features/sync/notices/sources";
import { getBankNotice } from "../../../src/features/sync/notices/service";
import { findSyncJob } from "../../../src/features/sync/scheduling/repository";
import type { Env } from "../../../src/platform/env";

vi.mock("../../../src/features/sync/scheduling/repository", () => ({
  findSyncJob: vi.fn(),
}));
afterEach(() => vi.unstubAllGlobals());

const failure = "2030-01-02T00:05:00Z";
const at = Date.parse(failure);
const label = "119/1/2(三) 上午7~12點，網銀與行動銀行暫停服務";
const link = (path: string) => `<a href="${path}"><span>${label}</span></a>`;

it("每家直接同步存款的銀行都有可比對的公開來源，非銀行不查公告", () => {
  const fixtures: Record<NoticeBank, string> = {
    esun: link("/zh-tw/about/announcement/announcement?i=x&amp;p=y"),
    cathaybk: `var LoginMsgList = [{"BannerContent":"${label}"}];`,
    sinopac: JSON.stringify({
      data: [{ title: label, url: "/MMA8/mma/html/news/test.htm" }],
    }),
    taishin: link("/TSB/personal/common/news/TSBankNews-000001/"),
    ctbc: `<div ng-init="{&#34;announceTitle&#34;:&#34;${label}&#34;,&#34;announceLink&#34;:&#34;/content/twrbo/zh_tw/index/ctbc_news/announcement/test&#34;}"></div>`,
    obank: link("/retail/event/event-announce/test"),
    hncb: link("/wps/portal/HNCB/msg/co-management/pb-latest-news/c0/test"),
    skbank: link("news/portal/123"),
    firstbank: link("/sites/fcb/zh_TW/123"),
    kgibank: `<div class="bb accordion__item"><p>${label}</p></div>`,
    megabank: link("/about/announcement/info/public/public-detail?sno=abc"),
    nextbank: link("/announcement/abc/event0001"),
    rakuten: link("/portal/news/123"),
    fubon: JSON.stringify({
      title: label,
      url: "/banking/news/digitalService/test.htm",
    }),
    feib: link("/activity?id=123"),
    ubot: JSON.stringify({ data: [{ title: "維護", content: label }] }),
    chb: JSON.stringify({ data: [{ title: label, id: "123" }] }),
  };
  for (const { id, capabilities } of connectorList) {
    const bank = canCheckBankNotice(id, "SYNC_FAILED", null);
    expect(bank, id).toBe(
      id !== "tdcc" && capabilities.some((c) => c === "bank_account"),
    );
    if (!bank) continue;
    const [item] = parseAnnouncements(id, fixtures[id]);
    expect(matchMaintenance(id, item.text, item.url, at), id).toMatchObject({
      service: "both",
      endsAt: "2030-01-02T04:00:00.000Z",
    });
    if (!["ctbc", "ubot", "cathaybk", "kgibank"].includes(id))
      expect(item.detail, id).toBe(true);
  }
});

it("只在失敗當下比對相關服務，排除維護結束、驗證錯誤與不相關的交易", () => {
  expect(
    matchMaintenance("skbank", label, "", Date.parse("2030-01-02T04:00:00Z")),
  ).toBeNull();
  expect(
    matchMaintenance(
      "esun",
      "2030/01/02 07:30～10:00 網路銀行暫停基金交易",
      "",
      at,
    ),
  ).toBeNull();
  expect(
    matchMaintenance(
      "ctbc",
      "2030/01/02 07:30～10:00 網路銀行暫停服務",
      "",
      at,
    ),
  ).toBeNull();
  expect(canCheckBankNotice("ctbc", "CTBC_EMAIL_OTP_REQUIRED", null)).toBe(
    false,
  );
  expect(canCheckBankNotice("esun", "SYNC_FAILED", "帳號或密碼錯誤")).toBe(
    false,
  );
  expect(
    canCheckBankNotice(
      "hncb",
      "HNCB_CONNECTION_FAILED",
      "華南登入頁沒有在期限內取得圖形驗證碼。",
    ),
  ).toBe(true);
  expect(
    canCheckBankNotice("hncb", "HNCB_CONNECTION_FAILED", "圖形驗證碼錯誤。"),
  ).toBe(false);

  const afternoon = "2030/01/02 下午2:00~5:00 網路銀行暫停服務";
  expect(
    matchMaintenance("esun", afternoon, "", Date.parse("2030-01-02T08:00:00Z")),
  ).toMatchObject({ endsAt: "2030-01-02T09:00:00.000Z" });
  expect(
    matchMaintenance("esun", afternoon, "", Date.parse("2030-01-02T10:00:00Z")),
  ).toBeNull();
  expect(
    matchMaintenance(
      "esun",
      "2030/01/02 晚上11:00~2:00 網路銀行暫停服務",
      "",
      Date.parse("2030-01-02T17:00:00Z"),
    ),
  ).toMatchObject({ endsAt: "2030-01-02T18:00:00.000Z" });

  expect(
    matchMaintenance(
      "hncb",
      "119年1月2日(星期三)上午07:00~12:00時段，因系統維護作業暫停本行之ATM、全國性繳費(稅)、電話銀行、網路銀行、網路ATM服務。",
      "",
      at,
    ),
  ).toMatchObject({ service: "online" });

  const split =
    "2030/01/02 07:00~08:00 網路銀行暫停服務；2030/01/02 10:00~11:00 行動銀行暫停服務";
  expect(
    matchMaintenance("esun", split, "", Date.parse("2030-01-01T23:30:00Z")),
  ).toMatchObject({ service: "online" });
  expect(
    matchMaintenance("esun", split, "", Date.parse("2030-01-02T02:30:00Z")),
  ).toBeNull();
});

it.each([
  ["暫停服務：網路銀行、ATM及繳費", "online"],
  ["暫停服務：ATM、網路銀行、繳費", "online"],
  ["暫停服務：繳費服務，網銀，ATM", "online"],
  ["暫停服務：ATM、繳費及網路銀行", "online"],
  ["暫停基金交易。ATM、網銀、行動銀行轉帳服務不受影響", null],
  ["網路銀行暫停服務。行動銀行不受影響", "online"],
  ["網路銀行暫停服務，行動銀行正常運作", "online"],
  ["暫停基金交易。可使用ATM、網銀、行動銀行", null],
  ["僅暫停網路銀行轉帳服務", null],
])("依暫停範圍判斷公告中的服務：%s", (text, expected) => {
  const notice = matchMaintenance(
    "hncb",
    `2030/01/02 07:30~10:00 ${text}`,
    "",
    at,
  );
  expect(notice?.service ?? null).toBe(expected);
});

it("只跟進官方明細，跨日公告標示海外限制，來源失敗仍能取得原同步狀態", async () => {
  const env = {} as Env;
  const job = {
    last_status: "failed",
    last_run_at: failure,
    last_error_code: "SYNC_FAILED",
    last_error: "transport",
  } as NonNullable<Awaited<ReturnType<typeof findSyncJob>>>;
  vi.mocked(findSyncJob).mockResolvedValue(job);
  const list = bankNoticePages.nextbank;
  const detail = list + "/event0001";
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        '<a href="https://example.invalid/announcement/abc/event0000">系統維護</a>' +
          `<a href="${detail}">系統維護</a>`,
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        "<p>2030 年 1 月 1 日15:00（星期二）至2030 年至 1 月 3 日（星期四）10:00系統維護，台灣以外地區無法使用網路銀行。</p>",
      ),
    );
  vi.stubGlobal("fetch", fetcher);
  const cached = new Map<string, Response>();
  vi.stubGlobal("caches", {
    open: async () => ({
      match: async (key: string) => cached.get(key)?.clone(),
      put: async (key: string, response: Response) => cached.set(key, response),
    }),
  });
  const read = () => getBankNotice(env, "nextbank", "https://example.test");
  expect(await read()).toMatchObject({
    lastRunAt: failure,
    notice: {
      url: detail,
      overseasOnly: true,
      endsAt: "2030-01-03T02:00:00.000Z",
    },
  });
  expect((await read()).notice?.url).toBe(detail);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([list, detail]);
  // Workers 預設不支援 redirect: "error"，會在正式環境直接拋錯。
  expect(fetcher.mock.calls.map(([, init]) => init.redirect)).toEqual([
    "manual",
    "manual",
  ]);
  const retry = "2030-01-02T00:20:00Z";
  vi.mocked(findSyncJob).mockResolvedValue({ ...job, last_run_at: retry });
  fetcher.mockRejectedValueOnce(new Error("offline"));
  expect(await read()).toEqual({
    lastRunAt: retry,
    notice: null,
    lookupFailed: true,
  });
  fetcher.mockResolvedValueOnce(new Response("<p>最新消息</p>"));
  expect(await read()).toEqual({ lastRunAt: retry, notice: null });
  // 已移除的公告不會說明維護時段，不視為讀取失敗。
  const gone = "2030-01-02T00:30:00Z";
  vi.mocked(findSyncJob).mockResolvedValue({ ...job, last_run_at: gone });
  fetcher
    .mockResolvedValueOnce(new Response(`<a href="${detail}">系統維護</a>`))
    .mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "/home/not_found.html" },
      }),
    );
  expect(await read()).toEqual({ lastRunAt: gone, notice: null });
  vi.mocked(findSyncJob).mockResolvedValue({ ...job, last_status: "success" });
  expect((await read()).notice).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(6);
});
