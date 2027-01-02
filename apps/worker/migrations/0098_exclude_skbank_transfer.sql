-- 「新光轉籍」改為預設不計入收支，已算過的交易日重算一次。
UPDATE bank_result_state SET revision = revision + 1
WHERE id = 1
  AND EXISTS (SELECT 1 FROM bank_transactions WHERE description LIKE '%新光轉籍%');

INSERT OR IGNORE INTO bank_result_dirty_days (day)
SELECT DISTINCT date(substr(coalesce(authorized_at, posted_date), 1, 10)) AS day
FROM bank_transactions
WHERE description LIKE '%新光轉籍%' AND day IS NOT NULL;
