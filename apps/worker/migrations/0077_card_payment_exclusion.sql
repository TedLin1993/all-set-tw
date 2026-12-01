-- 擴充信用卡繳費與卡端繳款入帳的系統規則，並為 AI 分類加上高信心信用卡繳款排除欄位。

UPDATE classification_rules
SET pattern = '^(?!.*(?:年費|管理費|製卡費|掛失|補發|手續費|服務費|匯費|利息|回饋|折抵|退款|退貨|儲值|加值|提領|悠遊卡|一卡通|愛金卡|金融卡|簽帳卡|提款卡|現金卡|儲值卡|禮品卡|點數卡|會員卡|晶片卡|\b(?:icash|ipass|easycard|debit\s*card|atm\s*card)\b)).*(?:卡費|卡款|繳卡|刷卡費|代扣卡|自扣卡|信用卡(?:款|費|帳單|繳款?|扣款?|還款?|自扣|代扣|自動扣繳)|信用卡.*(?:繳款|繳費|扣款|還款|自扣|自動扣繳|代扣)|(?:繳|代扣|扣繳|自扣|還)\s*信用卡|(?:台銀|台灣銀行|臺灣銀行|土銀|土地銀行|合庫|合作金庫|一銀|第一銀|第一銀行|第一商銀|華南|華銀|彰銀|彰化銀行|上海銀|上海商銀|上海銀行|富邦|台北富邦|臺北富邦|北富銀|國泰|國泰世華|世華|高雄銀|高雄銀行|兆豐|花旗|王道|台企銀|台灣企銀|臺灣企銀|渣打|台中銀|台中銀行|臺中銀|臺中銀行|京城|匯豐|滙豐|瑞興|華泰|新光|陽信|板信|三信|郵局|中華郵政|聯邦|遠東|遠銀|遠東商銀|元大|永豐|玉山|凱基|星展|台新|臺新|安泰|樂天|中信|中國信託|美國運通|amex)(?:商業)?(?:銀行)?(?:信用|信)?卡(?:費|款|繳款?|扣款?|代扣|自扣|帳單?)?(?:$|[\s\-－·•:：/()（）\d])|\b(?:credit\s*card|card)\s*(?:pay(?:ment)?|bill|repay(?:ment)?|auto\s*pay)\b|\b(?:pay|repay)\s*(?:credit\s*)?card\b)',
    updated_at = '2026-12-01T00:00:00.000Z'
WHERE id = 'system:bank:creditcard-payment';

UPDATE classification_rules
SET pattern = '^(?!.*(?:回饋|折抵|折讓|紅利|點數|退費|退款|退貨|年費|減免|\b(?:refund|cash\s*back|reward)\b)).*(?:自扣已入帳|繳款入帳|自動轉帳扣繳|自動扣繳|轉帳繳款|網銀繳款|跨行繳款|全國繳費網?繳款|感謝您?繳款|他行匯入繳款|他行繳款|\b(?:payment\s+received|auto\s*pay)\b)',
    updated_at = '2026-12-01T00:00:00.000Z'
WHERE id = 'system:bank:card-payment-received';

ALTER TABLE ai_classifications
  ADD COLUMN excluded_from_calculation INTEGER NOT NULL DEFAULT 0
  CHECK (excluded_from_calculation IN (0, 1));
