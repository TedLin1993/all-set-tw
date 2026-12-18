-- 保留 0091 既有配對的寫入順序；解除後重新確認不可重用識別碼。
DROP TRIGGER recurring_period_account_deleted;
DROP TRIGGER recurring_period_manual_deleted;
DROP TRIGGER recurring_period_posted;
ALTER TABLE recurring_expense_periods RENAME TO old_recurring_periods;
CREATE TABLE recurring_expense_periods (
  decision_id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_key TEXT NOT NULL,
  due_date TEXT NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES bank_transactions(id) ON DELETE CASCADE,
  UNIQUE (series_key, due_date)
);
INSERT INTO recurring_expense_periods(series_key, due_date, transaction_id)
  SELECT series_key, due_date, transaction_id FROM old_recurring_periods ORDER BY rowid;
DROP TABLE old_recurring_periods;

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
  UPDATE recurring_expense_snapshot SET token = lower(hex(randomblob(16)));
END;

CREATE TRIGGER recurring_period_manual_updated
AFTER UPDATE ON manual_recurring_expenses
BEGIN
  UPDATE recurring_expense_snapshot SET token = lower(hex(randomblob(16)));
END;

-- 辨識鍵可能仍以原帳戶開頭。配對的生命週期由實際交易的外鍵管理。
-- 保留仍有配對的快照供重建，即使原帳戶已刪除，也能從待確認清單解除。
DROP TRIGGER remove_recurring_bank_account;
CREATE TRIGGER remove_recurring_bank_account
AFTER DELETE ON bank_accounts
BEGIN
  UPDATE recurring_expense_snapshot
  SET token = lower(hex(randomblob(16))),
      analyzed_at = NULL,
      items = CASE WHEN items IS NOT NULL THEN (
        SELECT json_group_array(json(value)) FROM json_each(items)
        WHERE json_extract(value, '$.accountId') <> OLD.id OR EXISTS (
          SELECT 1 FROM recurring_expense_periods WHERE series_key = json_extract(value, '$.key')
        )
      ) END;
END;
