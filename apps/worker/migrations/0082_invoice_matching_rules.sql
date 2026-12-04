CREATE TABLE invoice_matching_rules (
  id TEXT NOT NULL PRIMARY KEY,
  seller_name TEXT NOT NULL,
  summary_prefix TEXT NOT NULL,
  UNIQUE (seller_name, summary_prefix)
);
