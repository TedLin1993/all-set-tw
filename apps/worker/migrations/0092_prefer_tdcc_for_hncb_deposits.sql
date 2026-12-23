-- 1. 刪除華南帳務總覽把頁面查詢時間（YYYYMMDDHHmmss）誤認成帳號而產生的存款帳戶。
-- 這些列沒有解析到任何餘額欄位（balanceStr 為空），真正的帳號不受影響；有交易或帳單的帳戶一律保留。
CREATE TABLE _hncb_phantom_accounts_0092 AS
SELECT id FROM bank_accounts
WHERE connector_id = 'hncb'
  AND source_id LIKE 'bank:hncb:20____________:TWD'
  AND json_extract(raw_payload, '$.balanceStr') = ''
  AND NOT EXISTS (SELECT 1 FROM bank_transactions t WHERE t.account_id = bank_accounts.id)
  AND NOT EXISTS (SELECT 1 FROM credit_card_bills b WHERE b.account_id = bank_accounts.id);

UPDATE bank_accounts SET canonical_account_id = NULL
WHERE canonical_account_id IN (SELECT id FROM _hncb_phantom_accounts_0092);
DELETE FROM bank_account_payment_accounts
WHERE payment_account_id IN (SELECT id FROM _hncb_phantom_accounts_0092);
DELETE FROM bank_balance_snapshots
WHERE account_id IN (SELECT id FROM _hncb_phantom_accounts_0092);
DELETE FROM bank_accounts
WHERE id IN (SELECT id FROM _hncb_phantom_accounts_0092);
DROP TABLE _hncb_phantom_accounts_0092;

-- 2. 華南只提供存款餘額，同一帳戶改以集保為準（與 linkCanonicalBankAccountsStatement 一致）。
UPDATE bank_accounts SET canonical_account_id = NULL
WHERE connector_id = 'tdcc'
  AND canonical_account_id IN (SELECT id FROM bank_accounts WHERE connector_id = 'hncb');

UPDATE bank_accounts
SET canonical_account_id = (
  SELECT tdcc.id FROM bank_accounts tdcc
  WHERE tdcc.connector_id = 'tdcc'
    AND tdcc.bank_code = bank_accounts.bank_code
    AND tdcc.account_last4 = bank_accounts.account_last4
    AND tdcc.currency = bank_accounts.currency
  LIMIT 1
)
WHERE connector_id = 'hncb'
  AND bank_code IS NOT NULL
  AND account_last4 IS NOT NULL;
