-- Merchant area: merchants charge their own customers with their own Pix2DePix account.
CREATE TABLE merchant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES account(id),
  status text NOT NULL CHECK (status IN ('active','disconnected')),
  api_key_enc bytea,
  webhook_secret_enc bytea,
  plan_name text,
  fee_bps integer,
  fee_fixed_cents bigint,
  settlement_delay_hours integer,
  limits jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'disconnected' OR api_key_enc IS NOT NULL)
);

-- The payer's CPF/CNPJ is sent to the provider and never stored; only the provider's masked copy is kept.
CREATE TABLE merchant_charge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchant(id),
  status text NOT NULL DEFAULT 'creating',
  failure_code text,
  failure_message text,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  fee_cents bigint,
  net_cents bigint,
  description text,
  payer_tax_masked text,
  p2d_id text UNIQUE,
  qr_code text,
  expires_at timestamptz,
  settlement_estimated_at timestamptz,
  settled_at timestamptz,
  blockchain_txid text,
  idempotency_key text NOT NULL,
  request_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX merchant_charge_list ON merchant_charge (merchant_id, created_at DESC, id);
CREATE INDEX merchant_charge_open ON merchant_charge (updated_at)
  WHERE status IN ('creating','created','awaiting_payment','paid_pending_settlement','canceled','expired');

CREATE TABLE merchant_withdrawal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchant(id),
  status text NOT NULL DEFAULT 'creating',
  failure_code text,
  failure_message text,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  depix_cents bigint,
  fee_cents bigint,
  payout_cents bigint,
  pix_key_type text NOT NULL,
  payee_tax_masked text,
  p2d_id text UNIQUE,
  deposit_address text,
  end_to_end_id text,
  sponsor_txid text UNIQUE,
  sponsor_hex text,
  idempotency_key text NOT NULL,
  request_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX merchant_withdrawal_list ON merchant_withdrawal (merchant_id, created_at DESC, id);

-- The operator also pays the network fee of merchant withdrawals.
ALTER TABLE sponsor_utxo
  ALTER COLUMN operation_id DROP NOT NULL,
  ADD COLUMN merchant_withdrawal_id uuid REFERENCES merchant_withdrawal(id),
  ADD CONSTRAINT sponsor_utxo_one_target CHECK ((operation_id IS NULL) <> (merchant_withdrawal_id IS NULL));
CREATE INDEX sponsor_utxo_merchant_withdrawal ON sponsor_utxo (merchant_withdrawal_id);
