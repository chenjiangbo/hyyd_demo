BEGIN;

ALTER TABLE "dajia_pension_applications"
  ADD COLUMN "application_no" VARCHAR(50);

-- 历史申请沿用曾经写入 ABI 的 B 端渠道订单号。
UPDATE "dajia_pension_applications"
   SET "application_no" = 'DJ-' || "id"::text;

ALTER TABLE "dajia_pension_applications"
  ALTER COLUMN "application_no" SET NOT NULL;

CREATE UNIQUE INDEX "dajia_pension_applications_application_no_key"
  ON "dajia_pension_applications"("application_no");

COMMIT;
