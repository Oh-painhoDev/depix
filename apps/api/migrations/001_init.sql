CREATE TABLE account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  public_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE auth_challenge (
  nonce text PRIMARY KEY,
  public_key text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE session (
  token_hash bytea PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES account(id),
  expires_at timestamptz NOT NULL
);
CREATE TABLE operator (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('support','operator','auditor')),
  token_hash bytea NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE operation (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES account(id),
  kind text NOT NULL CHECK (kind IN ('deposit','withdrawal')),
  status text NOT NULL DEFAULT 'creating' CHECK (status IN
    ('creating','pending','processing','review','completed','failed','expired','canceled','refunded')),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  payout_cents bigint,
  tax_id_enc bytea NOT NULL,
  tax_id_hmac bytea NOT NULL,
  pix_key_enc bytea,
  liquid_address text,
  pix_code text,
  provider_id text UNIQUE,
  provider_status text,
  med boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL,
  request_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key)
);
CREATE INDEX operation_account ON operation (account_id, created_at DESC, id);
CREATE INDEX operation_limit ON operation (tax_id_hmac, kind, created_at);
CREATE INDEX operation_open ON operation (updated_at)
  WHERE status IN ('pending','processing','review','expired');

-- detail must never hold personal data.
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('account','operator','system','provider')),
  actor_id text,
  action text NOT NULL,
  target_id text,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_target ON audit_log (target_id, id);
CREATE FUNCTION audit_append_only() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_no_change BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only();

-- Used only by the simulated provider.
CREATE TABLE sim_item (
  id text PRIMARY KEY,
  kind text NOT NULL,
  status text NOT NULL,
  amount_cents bigint NOT NULL
);
