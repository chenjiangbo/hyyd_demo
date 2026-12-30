ALTER TABLE "employees" ADD COLUMN "aia_user_id" VARCHAR(120);
CREATE UNIQUE INDEX "employees_aia_user_id_key" ON "employees"("aia_user_id");

CREATE TABLE "aia_collection_runs" (
    "id" UUID PRIMARY KEY,
    "employee_id" INTEGER NOT NULL,
    "user_id" VARCHAR(120) NOT NULL,
    "started_at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL,
    "finished_at" TIMESTAMP(3) WITHOUT TIME ZONE,
    "state" VARCHAR(20) NOT NULL,
    "order_count" INTEGER NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "aia_collection_runs_state_check"
        CHECK ("state" IN ('running', 'completed', 'partial_failure', 'error', 'paused')),
    CONSTRAINT "aia_collection_runs_employee_id_fkey" FOREIGN KEY ("employee_id")
        REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "aia_collection_runs_employee_id_started_at_idx" ON "aia_collection_runs"("employee_id", "started_at");

CREATE TABLE "aia_orders" (
    "task_no" VARCHAR(120) PRIMARY KEY,
    "case_no" VARCHAR(120) NOT NULL,
    "status" VARCHAR(2) NOT NULL,
    "last_run_id" UUID NOT NULL,
    "list_json" JSONB NOT NULL,
    "detail_json" JSONB NOT NULL,
    "first_seen_at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL,
    "last_seen_at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL,
    CONSTRAINT "aia_orders_status_check" CHECK ("status" IN ('01', '05', '12')),
    CONSTRAINT "aia_orders_last_run_id_fkey" FOREIGN KEY ("last_run_id")
        REFERENCES "aia_collection_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "aia_orders_case_no_idx" ON "aia_orders"("case_no");
CREATE INDEX "aia_orders_status_last_seen_at_idx" ON "aia_orders"("status", "last_seen_at");
CREATE INDEX "aia_orders_last_run_id_idx" ON "aia_orders"("last_run_id");
