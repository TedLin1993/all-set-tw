import type { ConnectorId } from "./connector-catalog";

/** 給使用者開啟的官方頁面。同步流程不主動讀取。 */
export const bankNoticePages: Partial<Record<ConnectorId, string>> = {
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
};
