-- Merchants on the DePix App (checkouts, products, recurring charges): each merchant's own sk_ key, one per environment.
CREATE TABLE depix_merchant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES account(id),
  active_environment text NOT NULL CHECK (active_environment IN ('live','test')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE depix_merchant_credential (
  merchant_id uuid NOT NULL REFERENCES depix_merchant(id),
  environment text NOT NULL CHECK (environment IN ('live','test')),
  api_key_enc bytea NOT NULL,
  -- From "My Business" in the DePix App dashboard; without it webhooks are refused and the mirror follows by polling.
  webhook_secret_enc bytea,
  depix_merchant_id text,
  name text,
  slug text,
  callback_url text,
  connected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, environment)
);

-- Mirror of each checkout created here; the truth is always GET /api/checkouts/:id.
CREATE TABLE depix_checkout (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES depix_merchant(id),
  environment text NOT NULL CHECK (environment IN ('live','test')),
  idempotency_key text NOT NULL,
  request_hash bytea NOT NULL,
  depix_id text UNIQUE,
  status text NOT NULL DEFAULT 'creating',
  payment_method text NOT NULL CHECK (payment_method IN ('pix','depix')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  description text,
  payer_tax_masked text,
  payment_url text,
  qr_code text,
  depix jsonb,
  is_live boolean,
  expires_at timestamptz,
  approved_at timestamptz,
  completed_at timestamptz,
  blockchain_txid text,
  rejection_reasons text[],
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX depix_checkout_merchant ON depix_checkout (merchant_id, created_at DESC);

-- checkout.unmatched_payment: DePix that reached the merchant address without a checkout to match.
CREATE TABLE depix_unmatched_payment (
  depix_id text NOT NULL,
  merchant_id uuid NOT NULL REFERENCES depix_merchant(id),
  environment text NOT NULL,
  status text NOT NULL,
  amount_cents bigint,
  txid text,
  vout integer,
  reason text,
  first_seen_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, depix_id)
);
