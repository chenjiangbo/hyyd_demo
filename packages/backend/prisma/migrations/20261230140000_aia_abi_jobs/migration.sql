CREATE TABLE "aia_abi_jobs" (
  "task_no" VARCHAR(120) PRIMARY KEY REFERENCES "aia_orders" ("task_no") ON DELETE CASCADE ON UPDATE CASCADE,
  "candidate_ddbh" VARCHAR(50) NOT NULL,
  "state" VARCHAR(12) NOT NULL DEFAULT 'pending',
  "abi_order_no" VARCHAR(50),
  "next_attempt_at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT LOCALTIMESTAMP,
  "lease_id" UUID,
  "note" VARCHAR(200),
  "prepared_run_id" UUID,
  "prepared_json" JSONB
);

CREATE UNIQUE INDEX "aia_abi_jobs_candidate_ddbh_key" ON "aia_abi_jobs" ("candidate_ddbh");
CREATE INDEX "aia_abi_jobs_state_next_attempt_at_idx" ON "aia_abi_jobs" ("state", "next_attempt_at");
CREATE INDEX "aia_abi_jobs_abi_order_no_idx" ON "aia_abi_jobs" ("abi_order_no");
