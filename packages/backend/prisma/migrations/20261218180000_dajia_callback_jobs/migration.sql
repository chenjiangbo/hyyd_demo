CREATE TABLE "dajia_pension_callback_jobs" (
  "application_id" UUID NOT NULL REFERENCES "dajia_pension_applications"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "event_status" VARCHAR(24) NOT NULL,
  "state" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMP(3) DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'),
  "lease_id" UUID,
  "lease_until" TIMESTAMP(3),
  "last_http_status" INTEGER,
  "last_partner_code" VARCHAR(32),
  "last_error" VARCHAR(64),
  "partner_record_id" VARCHAR(128),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'),
  PRIMARY KEY ("application_id", "event_status")
);

CREATE INDEX "dajia_pension_callback_jobs_state_next_idx"
  ON "dajia_pension_callback_jobs" ("state", "next_attempt_at");
