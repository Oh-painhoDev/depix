-- DePix App, individuals: what GET /api/deposits|withdrawals adds, webhook dedupe and the sandbox (sk_test_) mark.
ALTER TABLE operation
  ADD COLUMN provider_txid text,
  ADD COLUMN rejection_reasons text[],
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false;

-- X-DePix-Event-Id is stable across retries; a second delivery is acknowledged without work.
CREATE TABLE depix_webhook_event (
  event_id text PRIMARY KEY,
  event text NOT NULL,
  scope text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
