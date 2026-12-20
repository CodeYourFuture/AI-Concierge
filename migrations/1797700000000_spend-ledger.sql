-- Up Migration

-- Daily Gemini spend for the spend cap (#10): one running total per UTC day.
-- Amounts are whole micro-dollars (1 USD = 1,000,000), so they never need rounding.
-- These tables hold no personal data, only dates and amounts.

CREATE TABLE spend_days (
	day          date PRIMARY KEY,
	total_micros bigint NOT NULL DEFAULT 0 CHECK (total_micros >= 0)
);

-- One row per model call: its estimate is reserved first, then settled to the actual cost or released.
CREATE TABLE spend_reservations (
	id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	day             date NOT NULL REFERENCES spend_days (day),
	reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
	actual_micros   bigint CHECK (actual_micros >= 0),
	state           text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'settled', 'released')),
	created_at      timestamptz NOT NULL DEFAULT now()
);

-- The app reads, adds and updates spend rows but never deletes them.
-- concierge_app is created by 1797400000000_content-schema.sql.
GRANT SELECT, INSERT, UPDATE ON spend_days, spend_reservations TO concierge_app;

-- Down Migration

DROP TABLE IF EXISTS spend_reservations;
DROP TABLE IF EXISTS spend_days;
