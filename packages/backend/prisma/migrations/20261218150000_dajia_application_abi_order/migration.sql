ALTER TABLE "dajia_pension_applications"
  ADD COLUMN "visit_province_name" TEXT,
  ADD COLUMN "abi_order_no" VARCHAR(50),
  ADD COLUMN "abi_confirmed_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "dajia_pension_applications_abi_order_no_key"
  ON "dajia_pension_applications"("abi_order_no");

ALTER TABLE "dajia_pension_sessions"
  ADD COLUMN "resumed_application_id" UUID,
  ADD CONSTRAINT "dajia_pension_sessions_resumed_application_id_fkey"
    FOREIGN KEY ("resumed_application_id") REFERENCES "dajia_pension_applications"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
