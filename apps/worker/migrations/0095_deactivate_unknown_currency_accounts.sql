-- 幣別不明且最新餘額為 0 的存款帳戶不再顯示：集保回傳幣別 `NAN`，或華南帳務總覽沒有辨識出幣別（欄位空白或不在辨識清單內，既有資料無法區分）。
-- 空白或 `--` 等無效餘額不算 0，與同步的判斷一致。
-- 只標記停用並保留餘額歷史；之後同步到餘額時會自動恢復。華南目前無法自動登入，因此不能等下次同步。
UPDATE bank_accounts
SET inactive_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE inactive_at IS NULL
  AND (
    (
      connector_id = 'tdcc'
      AND currency = 'NAN'
      AND json_extract(raw_payload, '$.balanceAmt') GLOB '*0*'
      AND json_extract(raw_payload, '$.balanceAmt') NOT GLOB '*[^0.]*'
    )
    OR (
      connector_id = 'hncb'
      AND source_id LIKE 'bank:hncb:%'
      AND json_extract(raw_payload, '$.currencyStr') = ''
      AND json_extract(raw_payload, '$.balanceStr') <> ''
      AND json_extract(raw_payload, '$.balance') = 0
    )
  );
