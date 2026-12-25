ALTER TABLE "dajia_pension_applications"
  ADD COLUMN "patient_gender" VARCHAR(4),
  ADD COLUMN "second_contact_name" TEXT,
  ADD COLUMN "second_contact_phone" TEXT,
  ADD COLUMN "preferred_hospital" TEXT,
  ADD COLUMN "preferred_department" TEXT,
  ADD COLUMN "preferred_time" TIMESTAMP(0) WITHOUT TIME ZONE,
  ADD COLUMN "examination_item" TEXT,
  ADD COLUMN "request_remark" TEXT;
