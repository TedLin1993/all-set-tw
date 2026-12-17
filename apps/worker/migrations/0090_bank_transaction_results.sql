-- 來源資料與計算結果分離。revision 防止較早開始的重算覆蓋新設定。
CREATE TABLE bank_result_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL,
  published INTEGER NOT NULL,
  dirty_from TEXT NOT NULL
);
INSERT INTO bank_result_state VALUES (1, 1, 0, '');

CREATE TABLE bank_transaction_results (
  transaction_id TEXT NOT NULL PRIMARY KEY REFERENCES bank_transactions(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES classification_categories(id) ON DELETE CASCADE,
  classification_source TEXT NOT NULL,
  classification_rule_id TEXT REFERENCES classification_rules(id) ON DELETE SET NULL,
  classification_excluded INTEGER,
  is_refund INTEGER NOT NULL,
  excluded_from_calculation INTEGER NOT NULL,
  stale_pending INTEGER NOT NULL
);

CREATE TABLE bank_transaction_matches (
  transaction_id TEXT NOT NULL REFERENCES bank_transactions(id) ON DELETE CASCADE,
  match_type TEXT NOT NULL CHECK (match_type IN ('transfer','refund','credit_offset','card_payment','refund_offset')),
  peer_transaction_id TEXT REFERENCES bank_transactions(id) ON DELETE CASCADE,
  bill_id TEXT REFERENCES credit_card_bills(id) ON DELETE CASCADE,
  PRIMARY KEY (transaction_id, match_type),
  CHECK (transaction_id <> peer_transaction_id),
  CHECK ((peer_transaction_id IS NULL) <> (bill_id IS NULL)),
  CHECK (bill_id IS NULL OR match_type = 'card_payment')
);
CREATE INDEX idx_bank_matches_peer ON bank_transaction_matches(peer_transaction_id);
CREATE INDEX idx_bank_matches_bill ON bank_transaction_matches(bill_id) WHERE bill_id IS NOT NULL;

-- 只需追蹤最早可能改變的日期；空字串代表全量，發布後重設為上界。
CREATE INDEX idx_bank_results_pending ON bank_transactions(account_id)
  WHERE status = 'pending' AND matched_transaction_id IS NULL;

-- 同步、手動修改、去重與 AI 寫入均在來源變更的同一交易內失效。
CREATE TRIGGER invalidate_results_bank_transactions_insert
AFTER INSERT ON bank_transactions
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(date(NEW.authorized_at), date(NEW.posted_date), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_transactions_delete
AFTER DELETE ON bank_transactions
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(date(OLD.authorized_at), date(OLD.posted_date), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_transactions_update
AFTER UPDATE ON bank_transactions
WHEN (OLD.id IS NOT NEW.id OR
      OLD.connector_id IS NOT NEW.connector_id OR
      OLD.account_id IS NOT NEW.account_id OR
      OLD.source_id IS NOT NEW.source_id OR
      OLD.status IS NOT NEW.status OR
      OLD.amount IS NOT NEW.amount OR
      OLD.currency IS NOT NEW.currency OR
      OLD.description IS NOT NEW.description OR
      OLD.counterparty IS NOT NEW.counterparty OR
      OLD.posted_date IS NOT NEW.posted_date OR
      OLD.authorized_at IS NOT NEW.authorized_at OR
      OLD.transfer_peer_id IS NOT NEW.transfer_peer_id OR
      OLD.matched_transaction_id IS NOT NEW.matched_transaction_id)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(date(OLD.authorized_at), date(OLD.posted_date), ''),
    coalesce(date(NEW.authorized_at), date(NEW.posted_date), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_accounts_insert
AFTER INSERT ON bank_accounts
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_accounts_delete
AFTER DELETE ON bank_accounts
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_accounts_update
AFTER UPDATE ON bank_accounts
WHEN (OLD.id IS NOT NEW.id OR
      OLD.connector_id IS NOT NEW.connector_id OR
      OLD.account_type IS NOT NEW.account_type OR
      OLD.currency IS NOT NEW.currency OR
      OLD.account_last4 IS NOT NEW.account_last4 OR
      OLD.bank_code IS NOT NEW.bank_code OR
      OLD.canonical_account_id IS NOT NEW.canonical_account_id OR
      OLD.inactive_at IS NOT NEW.inactive_at OR
      OLD.source_id IS NOT NEW.source_id OR
      OLD.autopay_status IS NOT NEW.autopay_status OR
      OLD.autopay_bank_code IS NOT NEW.autopay_bank_code OR
      OLD.autopay_account_last4 IS NOT NEW.autopay_account_last4 OR
      OLD.autopay_account_source_id IS NOT NEW.autopay_account_source_id)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_balance_snapshots_insert
AFTER INSERT ON bank_balance_snapshots
WHEN EXISTS (SELECT 1 FROM bank_transactions WHERE account_id IN (NEW.account_id) AND status = 'pending' AND matched_transaction_id IS NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(date(NEW.as_of_at), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_balance_snapshots_delete
AFTER DELETE ON bank_balance_snapshots
WHEN EXISTS (SELECT 1 FROM bank_transactions WHERE account_id IN (OLD.account_id) AND status = 'pending' AND matched_transaction_id IS NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(date(OLD.as_of_at), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_balance_snapshots_update
AFTER UPDATE ON bank_balance_snapshots
WHEN (OLD.account_id IS NOT NEW.account_id OR
      OLD.as_of_at IS NOT NEW.as_of_at) AND EXISTS (SELECT 1 FROM bank_transactions WHERE account_id IN (OLD.account_id, NEW.account_id) AND status = 'pending' AND matched_transaction_id IS NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce(date(OLD.as_of_at), ''),
    coalesce(date(NEW.as_of_at), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_credit_card_bills_insert
AFTER INSERT ON credit_card_bills
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_credit_card_bills_delete
AFTER DELETE ON credit_card_bills
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_credit_card_bills_update
AFTER UPDATE ON credit_card_bills
WHEN (OLD.id IS NOT NEW.id OR
      OLD.account_id IS NOT NEW.account_id OR
      OLD.statement_amount IS NOT NEW.statement_amount OR
      OLD.paid_amount IS NOT NEW.paid_amount OR
      OLD.currency IS NOT NEW.currency OR
      OLD.payment_due_date IS NOT NEW.payment_due_date OR
      OLD.statement_closing_date IS NOT NEW.statement_closing_date)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_account_payment_accounts_insert
AFTER INSERT ON bank_account_payment_accounts
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_account_payment_accounts_delete
AFTER DELETE ON bank_account_payment_accounts
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_account_payment_accounts_update
AFTER UPDATE ON bank_account_payment_accounts
WHEN (OLD.account_id IS NOT NEW.account_id OR
      OLD.payment_account_id IS NOT NEW.payment_account_id)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_insert
AFTER INSERT ON bank_transaction_preferences
WHEN (NEW.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = NEW.transaction_id), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_delete
AFTER DELETE ON bank_transaction_preferences
WHEN (OLD.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = OLD.transaction_id), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_update
AFTER UPDATE ON bank_transaction_preferences
WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation) AND (OLD.excluded_from_calculation IS NOT NULL OR NEW.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = OLD.transaction_id), ''),
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = NEW.transaction_id), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_classification_overrides_insert
AFTER INSERT ON classification_overrides
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    CASE WHEN instr(NEW.target_id, '/') > 0 THEN '' ELSE coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = NEW.target_id), '') END)
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_classification_overrides_delete
AFTER DELETE ON classification_overrides
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    CASE WHEN instr(OLD.target_id, '/') > 0 THEN '' ELSE coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = OLD.target_id), '') END)
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_classification_overrides_update
AFTER UPDATE ON classification_overrides
WHEN (OLD.target_id IS NOT NEW.target_id OR
      OLD.target_type IS NOT NEW.target_type OR
      OLD.category_id IS NOT NEW.category_id)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    CASE WHEN instr(OLD.target_id, '/') > 0 THEN '' ELSE coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = OLD.target_id), '') END,
    CASE WHEN instr(NEW.target_id, '/') > 0 THEN '' ELSE coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = NEW.target_id), '') END)
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_classification_rules_insert
AFTER INSERT ON classification_rules
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_classification_rules_delete
AFTER DELETE ON classification_rules
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_classification_rules_update
AFTER UPDATE ON classification_rules
WHEN (OLD.id IS NOT NEW.id OR
      OLD.category_id IS NOT NEW.category_id OR
      OLD.target_type IS NOT NEW.target_type OR
      OLD.field IS NOT NEW.field OR
      OLD.operator IS NOT NEW.operator OR
      OLD.pattern IS NOT NEW.pattern OR
      OLD.priority IS NOT NEW.priority OR
      OLD.updated_at IS NOT NEW.updated_at OR
      OLD.enabled IS NOT NEW.enabled OR
      OLD.is_system IS NOT NEW.is_system OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = ''
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_ai_classifications_insert
AFTER INSERT ON ai_classifications
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = NEW.transaction_id), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_ai_classifications_delete
AFTER DELETE ON ai_classifications
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = OLD.transaction_id), ''))
  WHERE id = 1;
END;
CREATE TRIGGER invalidate_results_ai_classifications_update
AFTER UPDATE ON ai_classifications
WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR
      OLD.category_id IS NOT NEW.category_id OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = min(dirty_from,
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = OLD.transaction_id), ''),
    coalesce((SELECT date(coalesce(authorized_at, posted_date)) FROM bank_transactions WHERE id = NEW.transaction_id), ''))
  WHERE id = 1;
END;
