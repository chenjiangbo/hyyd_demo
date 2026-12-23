-- CreateTable
CREATE TABLE "dajia_pension_rights" (
    "id" BIGSERIAL NOT NULL,
    "third_unique_id" VARCHAR(128) NOT NULL,
    "pcc_id" VARCHAR(64) NOT NULL,
    "package_code" VARCHAR(64) NOT NULL,
    "status" SMALLINT NOT NULL,
    "service_start_time" TIMESTAMP(0) NOT NULL,
    "service_end_time" TIMESTAMP(0) NOT NULL,
    "id_card_type" VARCHAR(16) NOT NULL,
    "id_card_no_enc" BYTEA NOT NULL,
    "customer_name_enc" BYTEA,
    "customer_phone_enc" BYTEA,
    "revision" BIGINT NOT NULL DEFAULT 1,
    "synced_revision" BIGINT NOT NULL DEFAULT 0,
    "sync_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_sync_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dajia_pension_rights_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dajia_pension_nonces" (
    "access_key" VARCHAR(128) NOT NULL,
    "nonce" VARCHAR(10) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dajia_pension_nonces_pkey" PRIMARY KEY ("access_key","nonce")
);

-- CreateTable
CREATE TABLE "dajia_pension_tickets" (
    "id" CHAR(64) NOT NULL,
    "right_id" BIGINT NOT NULL,
    "service_code" VARCHAR(32) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "redeemed_at" TIMESTAMP(3),

    CONSTRAINT "dajia_pension_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dajia_pension_sessions" (
    "id" CHAR(64) NOT NULL,
    "public_ref" UUID NOT NULL,
    "right_id" BIGINT NOT NULL,
    "service_code" VARCHAR(32) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dajia_pension_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dajia_pension_applications" (
    "id" UUID NOT NULL,
    "session_ref" UUID NOT NULL,
    "right_id" BIGINT NOT NULL,
    "service_code" VARCHAR(32) NOT NULL,
    "status" VARCHAR(24) NOT NULL DEFAULT 'SUBMITTED',
    "contact_enc" BYTEA NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dajia_pension_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dajia_pension_audit" (
    "id" BIGSERIAL NOT NULL,
    "trace_id" VARCHAR(128) NOT NULL,
    "event" VARCHAR(32) NOT NULL,
    "third_unique_id" VARCHAR(128),
    "pcc_id" VARCHAR(64),
    "code" VARCHAR(8) NOT NULL,
    "http_status" SMALLINT NOT NULL,
    "elapsed_ms" INTEGER NOT NULL,
    "request_data" JSONB NOT NULL,
    "response_data" JSONB NOT NULL,
    "steps" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dajia_pension_audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dajia_pension_rights_third_unique_id_key" ON "dajia_pension_rights"("third_unique_id");

-- CreateIndex
CREATE UNIQUE INDEX "dajia_pension_rights_pcc_id_key" ON "dajia_pension_rights"("pcc_id");

-- CreateIndex
CREATE INDEX "dajia_pension_rights_next_sync_at_idx" ON "dajia_pension_rights"("next_sync_at");

-- CreateIndex
CREATE INDEX "dajia_pension_nonces_expires_at_idx" ON "dajia_pension_nonces"("expires_at");

-- CreateIndex
CREATE INDEX "dajia_pension_tickets_expires_at_idx" ON "dajia_pension_tickets"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "dajia_pension_sessions_public_ref_key" ON "dajia_pension_sessions"("public_ref");

-- CreateIndex
CREATE INDEX "dajia_pension_sessions_expires_at_idx" ON "dajia_pension_sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "dajia_pension_applications_session_ref_key" ON "dajia_pension_applications"("session_ref");

-- CreateIndex
CREATE INDEX "dajia_pension_applications_right_id_service_code_created_at_idx" ON "dajia_pension_applications"("right_id", "service_code", "created_at");

-- CreateIndex
CREATE INDEX "dajia_pension_audit_created_at_idx" ON "dajia_pension_audit"("created_at");

-- CreateIndex
CREATE INDEX "dajia_pension_audit_third_unique_id_created_at_idx" ON "dajia_pension_audit"("third_unique_id", "created_at");

-- AddForeignKey
ALTER TABLE "dajia_pension_tickets" ADD CONSTRAINT "dajia_pension_tickets_right_id_fkey" FOREIGN KEY ("right_id") REFERENCES "dajia_pension_rights"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dajia_pension_applications" ADD CONSTRAINT "dajia_pension_applications_right_id_fkey" FOREIGN KEY ("right_id") REFERENCES "dajia_pension_rights"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


CREATE SEQUENCE dajia_pension_pcc_seq AS BIGINT MAXVALUE 9999999999999999;
ALTER TABLE "dajia_pension_rights" ADD CHECK ("status" IN (0, 1)), ADD CHECK ("service_start_time" < "service_end_time");
ALTER TABLE "dajia_pension_applications" ADD CHECK ("status" IN ('SUBMITTED', 'CANCEL', 'ABNORMAL_CANCEL', 'CONSUMED'));
