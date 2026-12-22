ALTER TABLE sync_jobs ADD COLUMN disabled_bank_items TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(disabled_bank_items));
ALTER TABLE scheduled_sync_batch_results ADD COLUMN partial_detail TEXT;
