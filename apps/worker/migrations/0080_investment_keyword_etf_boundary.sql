-- 投資關鍵字的 etf 不得夾在英文字中（例如 NETFLIX），「台灣50ETF」仍會命中。
-- 同優先度規則依 updated_at 排序，因此不更新 updated_at，避免改變與捐款等規則的先後。
UPDATE classification_rules
SET pattern = '投資|證券|股票|基金|(?<![a-z])etf(?![a-z])|broker|tdcc|交割'
WHERE id = 'system:bank:investment-keywords';
