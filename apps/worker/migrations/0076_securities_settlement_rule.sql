-- 證券交割、定期定額買股與新股／基金申購款項屬於資金移動，預設歸為投資並排除收支計算。
INSERT OR IGNORE INTO classification_rules
  (id, category_id, target_type, field, operator, pattern, priority, enabled, is_system, source, description, created_at, updated_at, excluded_from_calculation)
VALUES (
  'system:bank:securities-settlement',
  'investment',
  'bank_transaction',
  'description',
  'regex',
  '^(?!.*(?:捐款|捐贈|政治獻金|(?<!高)股息|股利|配息|收益分配|手續費|處理費|交易費|保費|保險)).*(?:股票款|證券款|股款|交割|定期買股|定期定額|申購預扣|申購退還|申購扣款|申購款|基金申購|股票申購|新股申購)',
  107,
  1,
  1,
  'system',
  '證券交割、定期定額與申購款項（排除計算）',
  '2026-11-30T00:00:00.000Z',
  '2026-11-30T00:00:00.000Z',
  1
);
