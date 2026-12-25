-- AI 對定期扣款商家的判斷。每個商家只判斷一次，清除 AI 分類結果時保留。
CREATE TABLE ai_recurring_merchants (
  merchant TEXT NOT NULL PRIMARY KEY,
  recurring INTEGER NOT NULL CHECK (recurring IN (0, 1)),
  name TEXT,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 最近一次完成商家判斷時的交易資料浮水印。
ALTER TABLE ai_classification_settings ADD COLUMN merchant_watermark TEXT;
