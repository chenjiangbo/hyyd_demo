ALTER TABLE "dajia_pension_applications"
  ADD COLUMN "visit_city_code" VARCHAR(20),
  ADD COLUMN "visit_city_name" TEXT,
  ADD CONSTRAINT "dajia_applications_visit_city_pair"
    CHECK (("visit_city_code" IS NULL) = ("visit_city_name" IS NULL));
