-- ADR-10: the operator pays the network fee of withdrawals from its explicit L-BTC coins.
ALTER TABLE operation
  ADD COLUMN sponsor_txid text UNIQUE,
  ADD COLUMN sponsor_hex text;

-- One row per operator coin, reserved for one withdrawal; spent rows also count toward the daily budget.
CREATE TABLE sponsor_utxo (
  outpoint text PRIMARY KEY,
  operation_id uuid NOT NULL REFERENCES operation(id),
  value_sats bigint NOT NULL CHECK (value_sats > 0),
  reserved_until timestamptz NOT NULL,
  spent_at timestamptz,
  fee_sats bigint
);
CREATE INDEX sponsor_utxo_operation ON sponsor_utxo (operation_id);
