import {
  connectorCatalog,
  type BankMaintenanceNotice,
  type NoticeBank,
} from "@taiwan-fin-hub/shared";

export const maintenanceWords =
  /維護|停機|暫停|停止服務|服務中斷|無法使用|系統升級/;

// 僅使用公告中明示的年月日與起訖時間。民國年、西元年均按臺灣時間解讀。
const date = String.raw`(?:20\d{2}|1\d{2})[年/.-]\d{1,2}[月/.-]\d{1,2}日?`;
const clock = String.raw`(?:凌晨|上午|下午|晚上|中午|AM|PM)?\d{1,2}(?::\d{2}|[點時](?:\d{1,2}分)?)?(?:AM|PM)?`;
const range = new RegExp(
  `(?<!\\d)(${date})(${clock})(?:~|至|到|–|—|-)(${date})?(${clock})(?![\\d:])`,
  "gi",
);

function taipeiDay(value: string) {
  const [year, month, day] = value.split(/\D/).map(Number);
  const y = year < 200 ? year + 1911 : year;
  const midnight = new Date(Date.UTC(y, month - 1, day));
  if (midnight.getUTCMonth() !== month - 1 || midnight.getUTCDate() !== day)
    return NaN;
  return midnight.getTime() - 8 * 3600_000;
}

function timeOffset(value: string) {
  const [hour, minute = 0] = value.match(/\d+/g)!.map(Number);
  if (hour > 24 || minute > 59 || (hour === 24 && minute)) return NaN;
  let h = hour;
  if (/下午|晚上|中午|PM/i.test(value) && h < 12) h += 12;
  if (/凌晨|上午|AM/i.test(value) && h === 12) h = 0;
  return (h * 60 + minute) * 60_000;
}

function affectedService(
  bank: NoticeBank,
  context: string,
): BankMaintenanceNotice["service"] | null {
  // 排除照常運作的子句，避免把同一時段內未停用的服務一併列入。
  const clauses = context
    .split(/[。;!]|(?<=暫停服務|停止服務|暫停交易|正常運作|不受影響),/)
    .filter(
      (part) => !/不受(?:此次|本次)?影響|正常運作|照常提供|仍可使用/.test(part),
    );
  const text = clauses.join("。");
  if (!maintenanceWords.test(text)) return null;
  const listed = clauses.some(
    (part) =>
      /暫停|停止|停用|中斷|無法使用/.test(part) &&
      /(?:^|暫停|停止|本行之?|[:、,及與])(?:網路銀行|網銀|行動銀行)(?=$|[、,及與]|等?服務|暫停|停止)/.test(
        part,
      ),
  );
  // 官網同時公告非網銀服務，例如只有轉帳、換匯或基金交易暫停。
  const online = /網路銀行|網銀|MMA金融交易網|網行銀|網路\/行動銀行/.test(text);
  const mobile = /行動銀行|行銀|行動App|銀行App|NewNewBank|網銀\(?含App/i.test(
    text,
  );
  const broad =
    listed ||
    /所有交易及查詢|帳戶查詢|餘額查詢/.test(text) ||
    /(?:網銀|行動銀行|網路銀行|App)(?:將|皆|均|全面|暫時|停止|暫停|無法|提供|使用|進行|所有|各項|系統){0,5}(?:服務|維護|登入|查詢)/i.test(
      text,
    );
  const unrelated =
    /基金|證券|債券|代繳|轉帳|繳稅|提款|申貸|投資|信用卡申請|額調|開戶|換匯|繳費|推播通知|快速登入|裝置綁定|活動網頁|跨行交易|收單|代收|信託|外匯交易|交易安控|預借現金/;
  if (!broad && unrelated.test(text)) return null;
  if (/信用卡/.test(text) && !broad) {
    return connectorCatalog[bank].capabilities.some(
      (c) => c === "credit_card_bill",
    )
      ? "card"
      : null;
  }
  if (online || mobile) {
    if (online && mobile) return "both";
    const isMobile =
      bank !== "nextbank" &&
      connectorCatalog[bank].connectionMode.startsWith("api_");
    if (isMobile !== mobile) return null;
    return mobile ? "mobile" : "online";
  }
  return /(?:本行|全行|銀行|資訊)系統維護|系統服務暫停|全行停機/.test(text)
    ? "system"
    : null;
}

export function matchMaintenance(
  bank: NoticeBank,
  text: string,
  url: string,
  failedAt: number,
): BankMaintenanceNotice | null {
  if (!maintenanceWords.test(text)) return null;
  const normalized = text
    .normalize("NFKC")
    .replace(/\(\s*(?:星期|週|周)?\s*[一二三四五六日天]\s*\)/g, " ")
    // 保留日期和小時的分界，避免把 1/2 10:00 讀成 1/21 0:00。
    .replace(/(\d{3,4}[./-]\d{1,2}[./-]\d{1,2})\s+(?=\d)/g, "$1日")
    .replace(/\s+/g, "")
    .replace(/年至(?=\d{1,2}月)/g, "年")
    .replace(/(下午|晚上)(\d{1,2})~(\d{1,2})點/g, "$1$2點~$1$3點");
  const windows = [...normalized.matchAll(range)];
  for (const [i, match] of windows.entries()) {
    if (!/[:點時]/.test(match[0])) continue;
    const [, startDate, startTime, endDate, endTime] = match;
    const start = taipeiDay(startDate) + timeOffset(startTime);
    let end = taipeiDay(endDate || startDate) + timeOffset(endTime);
    if (!endDate && end < start) {
      // 「下午2:00~5:00」的結束端沿用開始端的上下午；仍早於開始時間才算跨日。
      const halfDay = 12 * 3600_000;
      const inheritsPm =
        /中午|下午|晚上|PM/i.test(startTime) &&
        !/凌晨|上午|中午|下午|晚上|AM|PM/i.test(endTime);
      end += inheritsPm && end + halfDay > start ? halfDay : 86400_000;
    }
    if (!(start <= failedAt && failedAt < end)) continue;
    const previous = windows[i - 1];
    const next = windows[i + 1];
    const matchEnd = match.index + match[0].length;
    let from = Math.max(
      previous ? previous.index + previous[0].length : 0,
      match.index - 65,
    );
    let to = Math.min(next?.index ?? Infinity, matchEnd + 220);
    // 同則公告有多個時段時，以句號、分號切開，避免沿用相鄰時段的服務描述。
    if (previous) {
      const lead = normalized.slice(from, match.index);
      from += lead.search(/[^;。]*$/);
    }
    if (next) {
      const tail = normalized.slice(matchEnd, to);
      const cut = Math.max(tail.lastIndexOf(";"), tail.lastIndexOf("。"));
      if (cut >= 0) to = matchEnd + cut + 1;
    }
    const context = normalized.slice(from, to);
    const service = affectedService(bank, context);
    if (!service) continue;
    return {
      url,
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(end).toISOString(),
      service,
      overseasOnly: /台灣以外|臺灣以外|海外地區|境外地區|海外IP/i.test(context),
    };
  }
  return null;
}
