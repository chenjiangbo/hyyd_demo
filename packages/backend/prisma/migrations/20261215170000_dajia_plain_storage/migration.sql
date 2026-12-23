BEGIN;

LOCK TABLE "dajia_pension_rights", "dajia_pension_applications" IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "dajia_pension_rights")
     OR EXISTS (SELECT 1 FROM "dajia_pension_applications") THEN
    RAISE EXCEPTION 'Existing Dajia encrypted business data must be converted before applying this migration';
  END IF;
END $$;

ALTER TABLE "dajia_pension_rights"
  DROP COLUMN "id_card_no_enc",
  DROP COLUMN "customer_name_enc",
  DROP COLUMN "customer_phone_enc",
  ADD COLUMN "id_card_no" VARCHAR(64) NOT NULL,
  ADD COLUMN "customer_name" VARCHAR(80),
  ADD COLUMN "customer_phone" VARCHAR(21);

ALTER TABLE "dajia_pension_applications"
  DROP COLUMN "contact_enc",
  ADD COLUMN "contact_name" VARCHAR(80) NOT NULL,
  ADD COLUMN "contact_phone" VARCHAR(21) NOT NULL;

COMMIT;

