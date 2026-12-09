-- BrSwap conversions (DePiX or USDT Liquid to a token on another network), made through the BrSwap partner API.
-- The order id and status come from BrSwap; the wallet keeps its own copy so the history survives a BrSwap outage.
CREATE TABLE brswap_order (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account(id),
  brswap_order_id text UNIQUE,
  -- Our idempotency key for the create call: a retry of the same request returns the same BrSwap order.
  idempotency_key uuid NOT NULL UNIQUE,
  source_asset text NOT NULL CHECK (source_asset IN ('depix','usdt_liquid')),
  destination_chain text NOT NULL,
  destination_asset text NOT NULL,
  recipient_address text NOT NULL,
  deposit_address text,
  deposit_amount text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','waiting_deposit','partial_deposit','processing','pending_review','completed','expired','cancelled','failed','refund','refunded')),
  status_detail text,
  delivered_amount text,
  liquid_txid text,
  output_txid text,
  refund_txid text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX brswap_order_account_idx ON brswap_order (account_id, created_at DESC);
