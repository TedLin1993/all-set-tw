-- 來源移轉時保留手動預估的金額與幣別。實際入帳幣別由交易本身提供。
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
  SET analyzed_at = NULL, token = lower(hex(randomblob(16)))
  WHERE instr(items, json_quote(OLD.id)) > 0;
END;

CREATE TRIGGER recurring_account_moved
AFTER UPDATE OF account_id ON bank_transactions
WHEN NEW.account_id <> OLD.account_id
BEGIN
  UPDATE manual_recurring_expenses SET account_id = NEW.account_id WHERE transaction_id = NEW.id;
END;

-- 換號合併必須先交接來源。阻止舊版同步直接刪除，解除連結則由新版明確清掉引用。
CREATE TRIGGER protect_recurring_source
BEFORE DELETE ON bank_transactions
WHEN OLD.connector_id <> 'manual'
  AND EXISTS (SELECT 1 FROM manual_recurring_expenses WHERE transaction_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Recurring source must be transferred before deletion');
END;

CREATE TRIGGER invalidate_recurring_source
AFTER DELETE ON bank_transactions
BEGIN
  UPDATE recurring_expense_snapshot
  SET analyzed_at = NULL, token = lower(hex(randomblob(16)))
  WHERE instr(items, json_quote(OLD.id)) > 0;
END;
