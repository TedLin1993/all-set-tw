ALTER TABLE manual_recurring_expenses ADD COLUMN currency TEXT NOT NULL DEFAULT 'TWD';
ALTER TABLE manual_recurring_expenses ADD COLUMN transaction_id TEXT REFERENCES bank_transactions(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX idx_manual_recurring_transaction ON manual_recurring_expenses(transaction_id);

-- 授權轉入帳後，扣款歷程與自動辨識都使用入帳交易。
CREATE TRIGGER recurring_authorization_posted
AFTER UPDATE OF matched_transaction_id ON bank_transactions
WHEN NEW.status = 'pending' AND NEW.matched_transaction_id IS NOT NULL
BEGIN
  UPDATE OR IGNORE manual_recurring_expenses
  SET transaction_id = NEW.matched_transaction_id
  WHERE transaction_id = NEW.id;
END;
