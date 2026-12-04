-- AlterTable
ALTER TABLE "employees" ADD COLUMN     "pingan_health_user_id" VARCHAR(120);

-- CreateTable
CREATE TABLE "pingan_health_collection_runs" (
    "id" UUID NOT NULL,
    "user_id" VARCHAR(120) NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "window_end" TIMESTAMP(3) NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "state" VARCHAR(24) NOT NULL,
    "order_count" INTEGER NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,

    CONSTRAINT "pingan_health_collection_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pingan_health_collection_pages" (
    "run_id" UUID NOT NULL,
    "page_num" INTEGER NOT NULL,
    "total_pages" INTEGER,
    "total_count" INTEGER,
    "row_count" INTEGER,
    "captured_at" TIMESTAMP(3) NOT NULL,
    "error" TEXT,

    CONSTRAINT "pingan_health_collection_pages_pkey" PRIMARY KEY ("run_id","page_num")
);

-- CreateTable
CREATE TABLE "pingan_health_orders" (
    "pah_order_no" VARCHAR(120) NOT NULL,
    "ord_id" VARCHAR(120),
    "sop_task_id" VARCHAR(120),
    "user_id" VARCHAR(120) NOT NULL,
    "employee_id" INTEGER NOT NULL,
    "last_run_id" UUID NOT NULL,
    "last_feedback_at" TIMESTAMP(3) NOT NULL,
    "first_seen_at" TIMESTAMP(3) NOT NULL,
    "last_seen_at" TIMESTAMP(3) NOT NULL,
    "list_json" JSONB NOT NULL,
    "detail_json" JSONB,
    "tasks_json" JSONB,
    "errors" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "pingan_health_orders_pkey" PRIMARY KEY ("pah_order_no")
);

-- CreateTable
CREATE TABLE "pingan_health_order_feedbacks" (
    "pah_order_no" VARCHAR(120) NOT NULL,
    "segment_id" VARCHAR(120) NOT NULL,
    "feedback_id" VARCHAR(120) NOT NULL,
    "task_id" VARCHAR(120) NOT NULL,
    "segment_name" TEXT NOT NULL,
    "feedback_json" JSONB NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pingan_health_order_feedbacks_pkey" PRIMARY KEY ("pah_order_no","segment_id","feedback_id")
);

-- CreateIndex
CREATE INDEX "pingan_health_collection_runs_employee_id_started_at_idx" ON "pingan_health_collection_runs"("employee_id", "started_at");

-- CreateIndex
CREATE INDEX "pingan_health_orders_employee_id_last_feedback_at_idx" ON "pingan_health_orders"("employee_id", "last_feedback_at");

-- CreateIndex
CREATE INDEX "pingan_health_orders_last_run_id_idx" ON "pingan_health_orders"("last_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "employees_pingan_health_user_id_key" ON "employees"("pingan_health_user_id");

-- AddForeignKey
ALTER TABLE "pingan_health_collection_runs" ADD CONSTRAINT "pingan_health_collection_runs_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pingan_health_collection_pages" ADD CONSTRAINT "pingan_health_collection_pages_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "pingan_health_collection_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pingan_health_orders" ADD CONSTRAINT "pingan_health_orders_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pingan_health_orders" ADD CONSTRAINT "pingan_health_orders_last_run_id_fkey" FOREIGN KEY ("last_run_id") REFERENCES "pingan_health_collection_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pingan_health_order_feedbacks" ADD CONSTRAINT "pingan_health_order_feedbacks_pah_order_no_fkey" FOREIGN KEY ("pah_order_no") REFERENCES "pingan_health_orders"("pah_order_no") ON DELETE CASCADE ON UPDATE CASCADE;

