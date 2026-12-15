CREATE TABLE manual_recurring_expenses (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT REFERENCES bank_accounts(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  interval_months INTEGER NOT NULL CHECK (interval_months IN (1, 2, 3, 6, 12)),
  next_date TEXT NOT NULL
);

CREATE TABLE recurring_expense_preferences (
  series_key TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  name TEXT,
  kind TEXT,
  manual_id TEXT UNIQUE REFERENCES manual_recurring_expenses(id) ON DELETE SET NULL,
  distinct_id TEXT REFERENCES manual_recurring_expenses(id) ON DELETE SET NULL,
  excluded INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0, 1)),
  cancelled_at TEXT
);

CREATE INDEX idx_recurring_expense_preferences_account
  ON recurring_expense_preferences(account_id);

CREATE TABLE recurring_expense_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  analyzed_at TEXT,
  token TEXT NOT NULL,
  items TEXT
);

-- 解除連結時立即移除該帳戶的扣款紀錄，並阻止進行中的分析寫回已刪除資料。
CREATE TRIGGER remove_recurring_bank_account
AFTER DELETE ON bank_accounts
BEGIN
  UPDATE recurring_expense_snapshot
  SET token = lower(hex(randomblob(16))),
      items = CASE WHEN items IS NOT NULL THEN (
        SELECT json_group_array(json(value)) FROM json_each(items)
        WHERE json_extract(value, '$.accountId') <> OLD.id
      ) END;
END;
