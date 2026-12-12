import { bankNoticePages, type NoticeBank } from "@taiwan-fin-hub/shared";
import { maintenanceWords } from "./maintenance";

export interface Announcement {
  text: string;
  url: string;
  detail: boolean;
}

// 僅允許跟進官方公告的同源明細，不轉送使用者提供的網址、headers 或 cookies。
const detailPaths: Partial<Record<NoticeBank, RegExp>> = {
  esun: /^\/zh-tw\/about\/announcement\/announcement\?i=[\w-]+&p=[\w-]+$/,
  sinopac: /^\/MMA8\/mma\/html\/news\/[\w-]+\.htm$/i,
  taishin: /^\/TSB\/personal\/common\/news\/TSBankNews-\d+\/$/,
  hncb: /^\/wps\/portal\/HNCB\/msg\/co-management\/pb-latest-news\/c\d+\/[\w+.%-]+$/,
  obank: /^\/zh-tw\/retail\/event\/event-announce\/[\w-]+$/,
  skbank: /^\/news\/(?:portal|system)\/\d+$/,
  firstbank: /^\/sites\/fcb\/(?:zh_TW\/)?[\w-]+$/,
  megabank:
    /^\/about\/announcement\/info\/public\/public-detail\?sno=[\da-f]+$/i,
  nextbank: /^\/announcement\/[\da-f]+\/event\d+$/,
  rakuten: /^\/portal\/news\/\d+$/,
  fubon: /^\/banking\/news\/[\w-]+\/[\w-]+\.html?$/i,
  feib: /^\/activity\?id=\d+$/,
  chb: /^\/frontend\/newsDetail\.jsp\?id=\d+$/,
};

export function noticeRequest(bank: NoticeBank): {
  url: string;
  body?: string;
} {
  switch (bank) {
    case "sinopac":
      return {
        url: "https://mma.sinopac.com/Shared/ws_adv.ashx",
        body: "mmacat=homeNews",
      };
    case "chb":
      return {
        url: "https://www.bankchb.com/frontend/jsp/getNewsInfo.jsp",
        body: "page=1&type=&pageSize=30",
      };
    case "ubot":
      return {
        url: "https://aem.ubot.com.tw/aem/svc/public/systemPost?system=nnbk&tag=newsIndex",
      };
    case "ctbc":
      return { url: "https://www.ctbcbank.com/twrbo/zh_tw/index.html" };
    case "skbank":
      return { url: "https://www.skbank.com.tw/news" };
    default:
      return { url: bankNoticePages[bank] };
  }
}

function decode(text: string) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&(?:quot|#34);/g, '"')
    .replace(/&(?:nbsp|#160);/g, " ");
}

function stripScripts(html: string) {
  return html.replace(
    /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,
    " ",
  );
}

function textOnly(html: string) {
  return decode(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function detailText(html: string) {
  return textOnly(stripScripts(html));
}

function detailUrl(bank: NoticeBank, href: string) {
  const base = new URL(bankNoticePages[bank]);
  if (bank === "skbank") base.pathname = "/";
  const parsed = URL.parse(decode(href), base);
  // 王道的清單有時省略語系。使用正式繁中路徑，不跟隨外部重新導向。
  if (bank === "obank" && parsed?.pathname.startsWith("/retail/")) {
    parsed.pathname = "/zh-tw" + parsed.pathname;
  }
  if (
    !parsed ||
    parsed.origin !== base.origin ||
    parsed.username ||
    parsed.password ||
    !detailPaths[bank]?.test(parsed.pathname + parsed.search)
  )
    return;
  parsed.hash = "";
  return parsed.href;
}

export function parseAnnouncements(bank: NoticeBank, source: string) {
  const list: Announcement[] = [];
  const add = (label: unknown, href?: unknown) => {
    if (typeof label !== "string") return;
    const text = textOnly(label);
    if (!maintenanceWords.test(text) || /維護(?:您的?)?自身權益/.test(text))
      return;
    const url = typeof href === "string" && detailUrl(bank, href);
    if (href && !url) return;
    if (url && list.some((item) => item.url === url)) return;
    list.push({ text, url: url || bankNoticePages[bank], detail: !!url });
  };

  if (bank === "sinopac" || bank === "chb" || bank === "ubot") {
    const rows = JSON.parse(source)?.data;
    if (Array.isArray(rows))
      for (const row of rows) {
        if (bank === "ubot") add([row?.title, row?.content].join(" "));
        else if (bank === "chb")
          add(row?.title, row?.url || "newsDetail.jsp?id=" + row?.id);
        else add(row?.title, row?.url);
      }
  } else if (bank === "cathaybk") {
    // 登入頁另有過期的隱藏對話框，只看現行的公告陣列。
    const json = source.match(
      /var\s+LoginMsgList\s*=\s*(\[[^\n]*?\])\s*;/,
    )?.[1];
    if (json)
      for (const row of JSON.parse(json))
        add([row.BannerTitle, row.BannerContent].join(" "));
  } else if (bank === "ctbc") {
    // 中信將公告嵌於 ng-init。內文頁需執行 JavaScript 驗證，Browser Run 也會被拒，只比對標題。
    for (const [, title] of decode(source).matchAll(
      /"announceTitle"\s*:\s*"([^"]+)"\s*,\s*"announceLink"/g,
    ))
      add(title);
  } else if (bank === "fubon") {
    // 富邦以內嵌 JSON 提供清單。
    for (const [, title, path] of decode(source).matchAll(
      /"title"\s*:\s*"([^"]+)"\s*,\s*"url"\s*:\s*"([^"]+)"/g,
    ))
      add(title, path.replaceAll("\\/", "/"));
  } else {
    const html = stripScripts(source);
    if (bank === "kgibank") {
      for (const item of html
        .split(/<div[^>]+class="bb accordion__item"[^>]*>/i)
        .slice(1))
        add(item);
    } else {
      for (const [, attrs, content] of html.matchAll(
        /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
      )) {
        const href = attrs.match(/\shref\s*=\s*["']([^"']+)["']/i)?.[1];
        if (href) add(content, href);
      }
    }
  }
  return list;
}
