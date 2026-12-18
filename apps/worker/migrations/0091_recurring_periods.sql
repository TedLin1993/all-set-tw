CREATE TABLE recurring_expense_periods (
  series_key TEXT NOT NULL,
  due_date TEXT NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES bank_transactions(id) ON DELETE CASCADE,
  PRIMARY KEY (series_key, due_date)
);

CREATE TRIGGER recurring_period_posted
AFTER UPDATE OF matched_transaction_id ON bank_transactions
WHEN NEW.status = 'pending' AND NEW.matched_transaction_id IS NOT NULL
BEGIN
  UPDATE OR IGNORE recurring_expense_periods
  SET transaction_id = NEW.matched_transaction_id WHERE transaction_id = OLD.id;
END;

CREATE TRIGGER recurring_period_manual_deleted
AFTER DELETE ON manual_recurring_expenses
BEGIN
  DELETE FROM recurring_expense_periods WHERE series_key = OLD.id;
END;

CREATE TRIGGER recurring_period_account_deleted
AFTER DELETE ON bank_accounts
BEGIN
  DELETE FROM recurring_expense_periods
  WHERE substr(series_key, 1, length(json_quote(OLD.id)) + 2) = '[' || json_quote(OLD.id) || ',';
END;
