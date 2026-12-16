ALTER TABLE aburto_sales.sales ADD COLUMN IF NOT EXISTS access_id text UNIQUE;
ALTER TABLE aburto_sales.email_jobs
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS first_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE aburto_sales.sync_jobs
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS revision bigint DEFAULT 1,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz;
CREATE INDEX IF NOT EXISTS email_due ON aburto_sales.email_jobs(status,next_attempt_at);
CREATE INDEX IF NOT EXISTS sync_due ON aburto_sales.sync_jobs(status,next_attempt_at);
CREATE INDEX IF NOT EXISTS provider_events ON aburto_sales.email_events(provider_id,received_at);
CREATE TABLE IF NOT EXISTS aburto_sales.integration_state (
  key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz DEFAULT now()
);
REVOKE ALL ON aburto_sales.integration_state FROM PUBLIC;

CREATE OR REPLACE FUNCTION aburto_sales.queue_sheet() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ref text;
BEGIN
  IF TG_TABLE_NAME='sales' THEN ref := NEW.checkout_session_id;
  ELSE ref := NEW.id; END IF;
  INSERT INTO aburto_sales.sync_jobs AS j(id,payload)
    VALUES (TG_TABLE_NAME||'/'||ref,jsonb_build_object('source',TG_TABLE_NAME,'ref',ref))
    ON CONFLICT(id) DO UPDATE SET revision=j.revision+1,status='pending',next_attempt_at=now(),attempts=0;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER sale_sync AFTER INSERT OR UPDATE OF payload ON aburto_sales.sales
 FOR EACH ROW EXECUTE FUNCTION aburto_sales.queue_sheet();
CREATE OR REPLACE TRIGGER access_sync AFTER INSERT OR UPDATE OF record ON aburto_sales.library_access
 FOR EACH ROW EXECUTE FUNCTION aburto_sales.queue_sheet();
