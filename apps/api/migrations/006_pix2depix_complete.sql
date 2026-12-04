-- Pix2DePix complete: test and live environments per merchant, split, settlements, webhook events,
-- Liquid transaction monitoring and reconciliation log. Nothing is dropped; existing keys are copied.

-- One credential per merchant and environment. The old key columns on merchant are kept but no longer used.
CREATE TABLE merchant_credential (
  merchant_id uuid NOT NULL REFERENCES merchant(id),
  environment text NOT NULL CHECK (environment IN ('live','test')),
  api_key_enc bytea NOT NULL,
  webhook_secret_enc bytea,
  p2d_merchant_id text,
  plan_name text,
  fee_bps integer,
  fee_fixed_cents bigint,
  settlement_delay_hours integer,
  limits jsonb NOT NULL DEFAULT '{}',
  webhook_url text,
  webhook_active boolean,
  connected_at timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  reconciled_at timestamptz,
  PRIMARY KEY (merchant_id, environment)
);
INSERT INTO merchant_credential (merchant_id, environment, api_key_enc, webhook_secret_enc, plan_name, fee_bps, fee_fixed_cents, settlement_delay_hours, limits)
  SELECT id, 'live', api_key_enc, webhook_secret_enc, plan_name, fee_bps, fee_fixed_cents, settlement_delay_hours, limits
  FROM merchant WHERE api_key_enc IS NOT NULL;

ALTER TABLE merchant
  DROP CONSTRAINT IF EXISTS merchant_check,
  ADD COLUMN active_environment text NOT NULL DEFAULT 'live' CHECK (active_environment IN ('live','test')),
  ADD COLUMN default_split jsonb,
  ADD COLUMN max_charge_cents bigint CHECK (max_charge_cents > 0),
  ADD COLUMN daily_charge_cents bigint CHECK (daily_charge_cents > 0);

ALTER TABLE merchant_charge
  ADD COLUMN environment text NOT NULL DEFAULT 'live' CHECK (environment IN ('live','test')),
  ADD COLUMN payer_name text,
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN paid_at timestamptz,
  ADD COLUMN provider_updated_at timestamptz,
  ADD COLUMN integrity_error text;
CREATE INDEX merchant_charge_env ON merchant_charge (merchant_id, environment, created_at DESC, id);
CREATE INDEX merchant_charge_admin ON merchant_charge (environment, status, created_at DESC);

ALTER TABLE merchant_withdrawal
  ADD COLUMN environment text NOT NULL DEFAULT 'live' CHECK (environment IN ('live','test')),
  ADD COLUMN requested_depix_cents bigint CHECK (requested_depix_cents > 0),
  ADD COLUMN paid_at timestamptz,
  ADD COLUMN provider_updated_at timestamptz;
ALTER TABLE merchant_withdrawal ALTER COLUMN amount_cents DROP NOT NULL;
CREATE INDEX merchant_withdrawal_env ON merchant_withdrawal (merchant_id, environment, created_at DESC, id);

-- Split of a charge: immutable destinations, plus what the provider reports after settlement.
CREATE TABLE merchant_charge_split (
  charge_id uuid PRIMARY KEY REFERENCES merchant_charge(id),
  status text NOT NULL DEFAULT 'requested',
  plan_fee_bps integer,
  txid text,
  completed_at timestamptz,
  failure_reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE merchant_charge_split_destination (
  charge_id uuid NOT NULL REFERENCES merchant_charge_split(charge_id),
  position smallint NOT NULL,
  address text NOT NULL,
  -- Hundredths of a percent: 60.25% is 6025. Never floating point.
  percent_bp integer NOT NULL CHECK (percent_bp BETWEEN 1 AND 10000),
  amount_cents bigint,
  PRIMARY KEY (charge_id, position),
  UNIQUE (charge_id, address)
);

-- One row per charge that reached "settled" with matching amount and identifiers.
CREATE TABLE merchant_settlement (
  charge_id uuid PRIMARY KEY REFERENCES merchant_charge(id),
  merchant_id uuid NOT NULL REFERENCES merchant(id),
  environment text NOT NULL,
  gross_cents bigint NOT NULL,
  fee_cents bigint NOT NULL,
  net_cents bigint NOT NULL,
  settled_at timestamptz,
  blockchain_txid text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Webhook events: deduplicated by the provider's id, processed by a queue, never with personal data.
CREATE TABLE p2d_webhook_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchant(id),
  environment text NOT NULL CHECK (environment IN ('live','test')),
  event_id text NOT NULL,
  event_type text NOT NULL,
  object_kind text,
  object_id text,
  external_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','ignored','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (merchant_id, event_id)
);
CREATE INDEX p2d_webhook_event_queue ON p2d_webhook_event (next_attempt_at) WHERE status = 'pending';

-- Liquid transactions the system watches until confirmed (settlements, splits, operator-paid withdrawals).
CREATE TABLE liquid_transaction (
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  purpose text NOT NULL CHECK (purpose IN ('settlement','split','sponsor')),
  ref_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown','mempool','confirmed','not_found')),
  block_height integer,
  confirmations integer,
  checked_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, purpose, ref_id)
);
CREATE INDEX liquid_transaction_open ON liquid_transaction (checked_at NULLS FIRST) WHERE status <> 'confirmed' OR confirmations < 2;

CREATE TABLE p2d_reconciliation_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  merchant_id uuid NOT NULL REFERENCES merchant(id),
  environment text NOT NULL,
  kind text NOT NULL,
  object_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, environment, kind, object_id)
);
