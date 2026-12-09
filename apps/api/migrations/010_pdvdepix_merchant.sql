-- Merchants on PDV DEPIX (https://pdvdepix.app): each merchant's own partner key (at_<prefix>_<secret>), encrypted.
-- PDV DEPIX has no sandbox: every key is production.
CREATE TABLE pdv_merchant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES account(id),
  api_key_enc bytea NOT NULL,
  -- "at_<prefix>": shown so the merchant can tell which key is connected; the secret part is never kept in clear.
  key_prefix text NOT NULL,
  connected_at timestamptz NOT NULL DEFAULT now()
);

-- Mirror of each Pix charge (PDV DEPIX deposit) created here; the truth is always GET /transactions/{id}.
-- PROCESSING means the Pix was paid; COMPLETED means the DePix was settled on-chain (spec, PartnerTransaction.status).
CREATE TABLE pdv_deposit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES pdv_merchant(id) ON DELETE CASCADE,
  idempotency_key uuid NOT NULL,
  request_hash bytea NOT NULL,
  pdv_id text,
  number text,
  status text NOT NULL DEFAULT 'CREATING',
  amount_cents bigint NOT NULL,
  net_amount_cents bigint,
  description text,
  payer_tax_masked text,
  payer_name text,
  qr_code text,
  hold_hours integer,
  release_at timestamptz,
  onchain_txid text,
  failure_code text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, idempotency_key),
  UNIQUE (merchant_id, pdv_id)
);
CREATE INDEX pdv_deposit_merchant_idx ON pdv_deposit (merchant_id, created_at DESC);
