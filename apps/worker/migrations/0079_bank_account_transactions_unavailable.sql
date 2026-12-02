-- 帳戶沒有交易明細的原因，讓介面與 MCP 說明只同步餘額的帳戶。
-- NULL 表示有交易明細；no_permission 表示網路銀行會員權限無法查詢此帳戶明細。
-- 每次同步都由來源重新寫入，權限恢復後自動清除。
ALTER TABLE bank_accounts ADD COLUMN transactions_unavailable_reason TEXT
  CHECK (
    transactions_unavailable_reason IS NULL
    OR transactions_unavailable_reason IN ('no_permission')
  );
