-- 單筆分類、AI 判斷與計算偏好只影響該筆前後的交易，改記錄異動的交易日，
-- 不再把 dirty_from 拉回該日而重算到今天。其他來源維持 dirty_from。
-- 找不到交易或日期無法判斷時仍全量重算；時區造成的一日誤差由重算範圍涵蓋。
CREATE TABLE bank_result_dirty_days (
  day TEXT NOT NULL PRIMARY KEY
);

DROP TRIGGER invalidate_results_bank_transaction_preferences_insert;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_insert
AFTER INSERT ON bank_transaction_preferences
WHEN (NEW.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (NEW.transaction_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_bank_transaction_preferences_delete;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_delete
AFTER DELETE ON bank_transaction_preferences
WHEN (OLD.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (OLD.transaction_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_bank_transaction_preferences_update;
CREATE TRIGGER invalidate_results_bank_transaction_preferences_update
AFTER UPDATE ON bank_transaction_preferences
WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation) AND (OLD.excluded_from_calculation IS NOT NULL OR NEW.excluded_from_calculation IS NOT NULL)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL
      OR (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (OLD.transaction_id, NEW.transaction_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_classification_overrides_insert;
CREATE TRIGGER invalidate_results_classification_overrides_insert
AFTER INSERT ON classification_overrides
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = NEW.target_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (NEW.target_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_classification_overrides_delete;
CREATE TRIGGER invalidate_results_classification_overrides_delete
AFTER DELETE ON classification_overrides
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = OLD.target_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (OLD.target_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_classification_overrides_update;
CREATE TRIGGER invalidate_results_classification_overrides_update
AFTER UPDATE ON classification_overrides
WHEN (OLD.target_id IS NOT NEW.target_id OR
      OLD.target_type IS NOT NEW.target_type OR
      OLD.category_id IS NOT NEW.category_id)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = OLD.target_id) IS NULL
      OR (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = NEW.target_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (OLD.target_id, NEW.target_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_ai_classifications_insert;
CREATE TRIGGER invalidate_results_ai_classifications_insert
AFTER INSERT ON ai_classifications
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (NEW.transaction_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_ai_classifications_delete;
CREATE TRIGGER invalidate_results_ai_classifications_delete
AFTER DELETE ON ai_classifications
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (OLD.transaction_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;

DROP TRIGGER invalidate_results_ai_classifications_update;
CREATE TRIGGER invalidate_results_ai_classifications_update
AFTER UPDATE ON ai_classifications
WHEN (OLD.transaction_id IS NOT NEW.transaction_id OR
      OLD.category_id IS NOT NEW.category_id OR
      OLD.excluded_from_calculation IS NOT NEW.excluded_from_calculation)
BEGIN
  UPDATE bank_result_state SET revision = revision + 1, dirty_from = CASE
    WHEN (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = OLD.transaction_id) IS NULL
      OR (SELECT date(substr(coalesce(authorized_at, posted_date), 1, 10))
        FROM bank_transactions WHERE id = NEW.transaction_id) IS NULL
    THEN '' ELSE dirty_from END
  WHERE id = 1;
  INSERT INTO bank_result_dirty_days (day)
  SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
  FROM bank_transactions WHERE id IN (OLD.transaction_id, NEW.transaction_id)
    AND day IS NOT NULL AND day NOT IN (SELECT day FROM bank_result_dirty_days);
END;
