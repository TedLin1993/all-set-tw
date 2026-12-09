-- Support O(log N) MAX(updated_at) watermark lookups for periodic AI classification checks.
CREATE INDEX IF NOT EXISTS idx_bank_transactions_updated_at
  ON bank_transactions (updated_at);

CREATE INDEX IF NOT EXISTS idx_invoices_updated_at
  ON invoices (updated_at);

CREATE INDEX IF NOT EXISTS idx_invoice_transaction_preferences_updated_at
  ON invoice_transaction_preferences (updated_at);

-- Support partial-index scans for DISTINCT connector_id WHERE cost_basis IS NOT NULL
-- in net-worth stock cost calculations without scanning positions lacking cost_basis.
CREATE INDEX IF NOT EXISTS idx_investment_positions_cost_connectors
  ON investment_positions (connector_id)
  WHERE cost_basis IS NOT NULL;
