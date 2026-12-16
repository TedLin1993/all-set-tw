-- 同一來源不可重複新增，但銀行去重時可將既有設定移至同一交易。
DROP INDEX idx_manual_recurring_transaction;
CREATE INDEX idx_manual_recurring_transaction ON manual_recurring_expenses(transaction_id);
CREATE TRIGGER prevent_duplicate_recurring_source
BEFORE INSERT ON manual_recurring_expenses
WHEN NEW.transaction_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM manual_recurring_expenses WHERE transaction_id = NEW.transaction_id
)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- 尚未發布的分析也可能讀過舊 ID。每次換號都輪替 token，只清除受影響的分析時間。
DROP TRIGGER recurring_authorization_posted;
CREATE TRIGGER recurring_authorization_posted
AFTER UPDATE OF matched_transaction_id ON bank_transactions
WHEN NEW.status = 'pending' AND NEW.matched_transaction_id IS NOT NULL
  AND NEW.matched_transaction_id IS NOT OLD.matched_transaction_id
BEGIN
  UPDATE manual_recurring_expenses
  SET transaction_id = NEW.matched_transaction_id,
      account_id = (SELECT account_id FROM bank_transactions WHERE id = NEW.matched_transaction_id)
  WHERE transaction_id = NEW.id;
  UPDATE recurring_expense_snapshot
  SET token = lower(hex(randomblob(16))),
      analyzed_at = CASE WHEN instr(items, json_quote(OLD.id)) > 0 THEN NULL ELSE analyzed_at END;
END;

DROP TRIGGER invalidate_recurring_source;
CREATE TRIGGER invalidate_recurring_source
AFTER DELETE ON bank_transactions
BEGIN
  UPDATE recurring_expense_snapshot
  SET token = lower(hex(randomblob(16))),
      analyzed_at = CASE WHEN instr(items, json_quote(OLD.id)) > 0 THEN NULL ELSE analyzed_at END;
END;
