-- 卡端正數「還款」等繳款摘要與預設排除使用相同關鍵字。
UPDATE classification_rules
SET pattern = '^(?!.*(?:回饋|折抵|折讓|紅利|點數|退費|退款|退貨|年費|減免|\b(?:refund|cash\s*back|reward)\b)).*(?:繳款|還款|扣繳|自扣|\b(?:payment\s+received|auto\s*pay|card\s*payment)\b)',
    updated_at = '2026-12-01T00:00:00.000Z'
WHERE id = 'system:bank:card-payment-received';
