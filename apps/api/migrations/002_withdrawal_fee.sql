-- What the wallet must send on a withdrawal: deposit_cents to liquid_address plus fee_cents to fee_address, in one transaction.
ALTER TABLE operation
  ADD COLUMN deposit_cents bigint CHECK (deposit_cents > 0),
  ADD COLUMN fee_cents bigint CHECK (fee_cents > 0),
  ADD COLUMN fee_address text,
  ADD CONSTRAINT operation_fee_pair CHECK ((fee_cents IS NULL) = (fee_address IS NULL));
