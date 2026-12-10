BEGIN;

ALTER TABLE "pingan_health_collection_pages"
  ADD COLUMN "stage" VARCHAR(16) NOT NULL DEFAULT 'feedback',
  DROP CONSTRAINT "pingan_health_collection_pages_pkey",
  ADD PRIMARY KEY ("run_id", "stage", "page_num");

ALTER TABLE "pingan_health_orders"
  ADD COLUMN "stage" VARCHAR(16) NOT NULL DEFAULT 'feedback',
  ALTER COLUMN "last_feedback_at" DROP NOT NULL;

COMMIT;
