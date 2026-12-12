import type { ConnectorId } from "./connector-catalog";

/** 給使用者開啟的官方頁面。公告查詢只讀取公開資料，不需要網銀登入。 */
export const bankNoticePages = {
  esun: "https://www.esunbank.com/zh-tw/about/announcement/public/all?category=stop",
  cathaybk: "https://www.cathaybk.com.tw/MyBank/",
  sinopac: "https://mma.sinopac.com/MemberPortal/Member/NextWebLogin.aspx",
  taishin: "https://www.taishinbank.com.tw/TSB/personal/common/news/",
  ctbc: "https://www.ctbcbank.com/twrbo/zh_tw/index/ctbc_news/announcement.html",
  obank: "https://www.o-bank.com/zh-tw/retail/event/event-announce",
  hncb: "https://www.hncb.com.tw/wps/portal/HNCB/per_finance/service/public_item/latest_news",
  skbank: "https://www.skbank.com.tw/CF-news/",
  firstbank: "https://www.firstbank.com.tw/sites/fcb/FixedAnnouncement",
  kgibank:
    "https://www.kgibank.com.tw/zh-tw/others/news-listing?type=50adb9547cd54aa494e6d292eed32031&subType=32d3867888d34a7c82cfe772981f0ba0",
  megabank:
    "https://www.megabank.com.tw/about/announcement/info/public?category=DigitalFinance",
  nextbank:
    "https://www.nextbank.com.tw/announcement/4d564449a2000000b0849bc50dd647e7",
  rakuten: "https://www.rakuten-bank.com.tw/portal/news",
  fubon: "https://www.fubon.com/banking/news/index.htm",
  feib: "https://www.feib.com.tw/activity/list?p=1",
  ubot: "https://newnewbank.com.tw/",
  chb: "https://www.bankchb.com/frontend/newsInfo.jsp",
} as const satisfies Partial<Record<ConnectorId, string>>;

export type NoticeBank = keyof typeof bankNoticePages;

export function canCheckBankNotice(
  id: ConnectorId,
  code: string | null,
  message: string | null,
): id is NoticeBank {
  if (!Object.hasOwn(bankNoticePages, id)) return false;
  if (code && code !== "SYNC_FAILED" && !code.endsWith("_CONNECTION_FAILED"))
    return false;
  // 登入頁沒載入驗證碼圖片屬於連線失敗，可能正逢維護，不視為驗證錯誤。
  const text = (message ?? "").replace(
    /登入頁沒有(?:在期限內)?(?:取得|顯示|更新)(?:圖形)?驗證碼|未回傳圖形驗證碼/g,
    "",
  );
  return !/帳密|密碼|驗證碼|OTP|重新驗證|重新連線|帳號鎖定|credentials|captcha|session_conflict|account_unavailable|D1_ERROR|QUEUE_TIMEOUT/i.test(
    text,
  );
}
