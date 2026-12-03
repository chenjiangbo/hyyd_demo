ALTER TABLE "green_pass_id_card_jobs"
    ADD COLUMN IF NOT EXISTS "reason_code" TEXT,
    ADD COLUMN IF NOT EXISTS "model_name" TEXT,
    ADD COLUMN IF NOT EXISTS "model_attachment_ids" JSONB;
