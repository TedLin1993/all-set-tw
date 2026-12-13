-- 舊批次無法由負債合計判斷是否缺少餘額，保留 NULL。
ALTER TABLE scheduled_sync_batches
  ADD COLUMN debt_balances_complete_after INTEGER;
