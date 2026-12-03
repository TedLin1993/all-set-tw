-- 將第一銀行、華南、兆豐與台北富邦既有的未配對信用卡未出帳列由 pending 升級為 posted，
-- 並補上 raw_payload.unbilled = true，使部署後立即符合「只有即時授權使用 pending」的統一語意，
-- 避免既有未出帳消費在下一次同步前被誤判為逾期未入帳授權。
UPDATE bank_transactions
SET
  status = 'posted',
  raw_payload = CASE
    WHEN json_valid(raw_payload) AND json_type(raw_payload) = 'object'
      THEN json_set(raw_payload, '$.unbilled', json('true'))
    ELSE json_object('unbilled', json('true'))
  END
WHERE connector_id IN ('firstbank', 'hncb', 'megabank', 'fubon')
  AND status = 'pending'
  AND matched_transaction_id IS NULL
  AND account_id IN (
    SELECT id FROM bank_accounts WHERE account_type = 'credit'
  );
