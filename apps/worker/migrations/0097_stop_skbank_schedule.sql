-- 新光銀行已併入台新銀行，網銀與 App 停止服務；關閉排程，避免每天同步失敗。
-- 帳戶、交易、帳單與連線設定都保留。
UPDATE sync_jobs
SET enabled = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE connector_id = 'skbank';
