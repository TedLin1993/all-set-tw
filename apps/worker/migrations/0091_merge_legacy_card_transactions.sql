-- 只處理已共存的新舊明細。先固定整批對應，移轉設定後再刪除，不依賴同步當下的回應。
CREATE TABLE _card_merges_0091 (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL);

INSERT INTO _card_merges_0091
WITH ctbc AS MATERIALIZED (
  SELECT id, account_id, source_id, currency, amount, description, posted_date,
    date(authorized_at, '+8 hours') AS purchase_day,
    coalesce(card_last4, raw_payload ->> '$.cardLast4') AS card,
    raw_payload ->> '$.authorizationMatched' AS promoted,
    raw_payload ->> '$.syncSourceId' AS synced,
    raw_payload ->> '$.legacySourceId' AS legacy,
    raw_payload ->> '$.authorizationHash' AS auth,
    raw_payload ->> '$.referenceHash' AS ref
  FROM bank_transactions
  WHERE connector_id = 'ctbc' AND source_id LIKE 'ctbc:card:tx:%'
    AND status = 'posted' AND matched_transaction_id IS NULL AND json_valid(raw_payload)
), payments AS (
  -- 永豐繳款的卡號欄曾依序使用末四碼、payment、payment-摘要雜湊。
  -- 先找現存的最新格式，避免連鎖合併。不同繳款序號永遠分開。
  SELECT id, account_id, currency, amount, description,
    substr(coalesce(authorized_at,posted_date),1,10) AS day,
    source_id,
    CASE WHEN source_id LIKE '%:payment-%' THEN 2
         WHEN source_id LIKE '%:payment:%' THEN 1 ELSE 0 END AS version
  FROM bank_transactions
  WHERE connector_id = 'sinopac' AND amount > 0 AND status = 'posted'
    AND source_id LIKE 'sinopac:card:tx:v2:%'
    AND (description LIKE '%自扣%' OR description LIKE '%繳款%')
), payment_pairs AS (
  SELECT a.id AS old_id, b.id AS new_id, b.version,
    max(b.version) OVER (PARTITION BY a.id) AS newest
  FROM payments a JOIN payments b
    ON b.account_id = a.account_id AND b.currency = a.currency AND a.day = b.day
    AND b.amount = a.amount AND b.description = a.description AND b.version > a.version
    AND a.source_id LIKE '%:' || substr(b.source_id, instr(b.source_id, ':payment') +
      CASE b.version WHEN 2 THEN length(':payment-00000000:') ELSE length(':payment:') END)
), candidates(old_id, new_id, payment) AS (
  -- 中信：保留授權 ID。另一種舊帳單以 legacySourceId 作主鍵，須有兩種銀行識別佐證。
  SELECT bill.id, keep.id, 0
  FROM ctbc bill JOIN ctbc keep
    ON keep.account_id = bill.account_id AND keep.amount = bill.amount
    AND keep.currency = bill.currency AND keep.description = bill.description
    AND keep.posted_date = bill.posted_date AND keep.purchase_day = bill.purchase_day
  WHERE bill.id <> keep.id AND coalesce(bill.promoted, 0) = 0
    AND bill.legacy LIKE 'ctbc:card:tx:%' AND bill.synced LIKE 'ctbc:card:tx:%'
    AND (
      (keep.promoted = 1 AND keep.auth IS NULL AND keep.synced = bill.legacy
        AND bill.source_id = bill.synced AND bill.source_id <> bill.legacy AND bill.card = keep.card
        AND bill.card GLOB '[0-9][0-9][0-9][0-9]')
      OR (bill.source_id = bill.legacy AND keep.source_id = keep.synced
        AND bill.synced <> bill.source_id AND bill.auth = keep.auth AND bill.ref = keep.ref
        AND length(bill.auth) = 64 AND length(bill.ref) = 64
        AND (bill.card = keep.card OR bill.card IS NULL OR keep.card IS NULL))
    )
  UNION ALL
  -- 玉山：舊識別碼包含入帳階段。
  SELECT a.id, b.id, 0
  FROM bank_transactions a JOIN bank_transactions b
    ON b.connector_id = a.connector_id AND b.account_id = a.account_id
    AND b.source_id = replace(replace(a.source_id, ':已入帳:', ':'), ':未入帳:', ':')
  WHERE a.connector_id = 'esun' AND a.source_id <> b.source_id
    AND a.currency = b.currency AND a.amount = b.amount
  UNION ALL
  -- 華南與永豐：舊版明細改用 v2，華南前後兩個日期欄位可能互換。
  SELECT a.id, b.id, 0
  FROM bank_transactions a JOIN bank_transactions b
    ON b.connector_id = a.connector_id AND b.account_id = a.account_id
    AND b.currency = a.currency AND b.amount = a.amount
  WHERE a.connector_id IN ('hncb','sinopac')
    AND a.source_id LIKE a.connector_id || ':card:tx:%'
    AND a.source_id NOT LIKE a.connector_id || ':card:tx:v2:%'
    AND b.source_id LIKE b.connector_id || ':card:tx:v2:%'
    AND (a.card_last4 IS NULL OR b.card_last4 IS NULL OR a.card_last4 = b.card_last4)
    AND b.status = 'posted' AND coalesce(a.description, '') = coalesce(b.description, '')
    AND (substr(a.posted_date,1,10) IN (substr(b.posted_date,1,10),substr(b.authorized_at,1,10))
      OR (a.connector_id = 'hncb' AND substr(a.authorized_at,1,10) IN
        (substr(b.posted_date,1,10),substr(b.authorized_at,1,10))))
  UNION ALL
  SELECT old_id, new_id, 1 FROM payment_pairs WHERE version = newest
), ranked AS (
  SELECT *, count(*) OVER (PARTITION BY old_id) AS targets FROM candidates
), eligible AS (
  SELECT new_id FROM ranked GROUP BY new_id
  HAVING max(targets) = 1 AND (count(*) = 1 OR min(payment) = 1)
    AND new_id NOT IN (SELECT old_id FROM candidates)
    AND max(old_id IN (SELECT new_id FROM candidates)) = 0
), members AS (
  SELECT new_id, old_id AS id FROM candidates
  UNION SELECT new_id, new_id FROM eligible
), safe AS (
  -- 整組檢查，不能覆蓋手動設定、重複連結發票或破壞一對一授權。
  SELECT m.new_id FROM members m JOIN eligible USING (new_id)
  JOIN bank_transactions t ON t.id = m.id
  LEFT JOIN classification_overrides c ON c.target_type = 'bank_transaction' AND c.target_id = m.id
  LEFT JOIN bank_transaction_preferences p ON p.transaction_id = m.id
  LEFT JOIN invoice_transaction_preferences i ON i.transaction_id = m.id AND i.decision = 'linked'
  LEFT JOIN bank_transactions pending ON pending.matched_transaction_id = m.id
  GROUP BY m.new_id
  HAVING count(DISTINCT c.category_id) <= 1 AND count(DISTINCT p.excluded_from_calculation) <= 1
    AND count(i.invoice_id) <= 1 AND count(pending.id) <= 1
    AND max(t.matched_transaction_id IS NOT NULL OR t.transfer_peer_id IS NOT NULL) = 0
)
SELECT old_id, new_id FROM candidates JOIN safe USING (new_id);

-- 中信保留較精確的時間，後續同步可用正式帳單識別碼更新原列。
UPDATE bank_transactions AS keep SET
  card_last4 = coalesce(keep.card_last4, bill.card_last4),
  card_name = coalesce(keep.card_name, bill.card_name),
  raw_payload = CASE WHEN keep.raw_payload ->> '$.authorizationMatched' = 1
    THEN json_set(bill.raw_payload, '$.authorizationMatched', json('true'))
    ELSE bill.raw_payload END
FROM _card_merges_0091 m JOIN bank_transactions bill ON bill.id = m.old_id
WHERE keep.id = m.new_id AND keep.connector_id = 'ctbc';

INSERT INTO bank_transaction_preferences(transaction_id, excluded_from_calculation, note, created_at, updated_at)
SELECT m.new_id, max(p.excluded_from_calculation),
  group_concat(CASE WHEN p.note IS NOT dest.note THEN p.note END, char(10) ORDER BY p.transaction_id),
  min(p.created_at), max(p.updated_at)
FROM _card_merges_0091 m JOIN bank_transaction_preferences p ON p.transaction_id = m.old_id
LEFT JOIN bank_transaction_preferences dest ON dest.transaction_id = m.new_id
GROUP BY m.new_id
ON CONFLICT(transaction_id) DO UPDATE SET
  excluded_from_calculation = coalesce(bank_transaction_preferences.excluded_from_calculation, excluded.excluded_from_calculation),
  note = CASE WHEN excluded.note IS NULL THEN bank_transaction_preferences.note
    WHEN bank_transaction_preferences.note IS NULL THEN excluded.note
    ELSE bank_transaction_preferences.note || char(10) || excluded.note END,
  updated_at = max(bank_transaction_preferences.updated_at, excluded.updated_at);

INSERT INTO classification_overrides(id, target_type, target_id, category_id, created_at, updated_at)
SELECT 'override:bank_transaction:' || m.new_id, 'bank_transaction', m.new_id,
  c.category_id, min(c.created_at), max(c.updated_at)
FROM _card_merges_0091 m JOIN classification_overrides c
  ON c.target_type = 'bank_transaction' AND c.target_id = m.old_id
GROUP BY m.new_id, c.category_id
ON CONFLICT(target_type, target_id) DO NOTHING;

UPDATE manual_recurring_expenses SET transaction_id = m.new_id, account_id = t.account_id
FROM _card_merges_0091 m JOIN bank_transactions t ON t.id = m.new_id
WHERE transaction_id = m.old_id;
UPDATE invoice_transaction_preferences SET transaction_id = m.new_id
FROM _card_merges_0091 m WHERE transaction_id = m.old_id;
UPDATE bank_transactions SET transfer_peer_id = m.new_id
FROM _card_merges_0091 m WHERE transfer_peer_id = m.old_id;
UPDATE bank_transactions SET matched_transaction_id = m.new_id
FROM _card_merges_0091 m WHERE matched_transaction_id = m.old_id;

UPDATE ai_classifications SET transaction_id = m.new_id
FROM (SELECT new_id, min(old_id) AS old_id FROM _card_merges_0091
  WHERE old_id IN (SELECT transaction_id FROM ai_classifications) GROUP BY new_id) m
WHERE transaction_id = m.old_id AND m.new_id NOT IN (SELECT transaction_id FROM ai_classifications);
DELETE FROM ai_classifications WHERE transaction_id IN (SELECT old_id FROM _card_merges_0091);
DELETE FROM classification_overrides WHERE target_type = 'bank_transaction'
  AND target_id IN (SELECT old_id FROM _card_merges_0091);
DELETE FROM bank_transaction_preferences WHERE transaction_id IN (SELECT old_id FROM _card_merges_0091);
DELETE FROM bank_transactions WHERE id IN (SELECT old_id FROM _card_merges_0091);
DROP TABLE _card_merges_0091;
