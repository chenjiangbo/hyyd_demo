ALTER TABLE "pingan_health_orders"
  ADD COLUMN "medical_info" JSONB,
  ADD COLUMN "medical_fingerprint" TEXT,
  ADD COLUMN "medical_next_attempt_at" TIMESTAMP(3) WITHOUT TIME ZONE;
