ALTER TABLE "employees" ADD COLUMN "xinhua_user_id" VARCHAR(120);

CREATE UNIQUE INDEX "employees_xinhua_user_id_key" ON "employees"("xinhua_user_id");

CREATE TABLE "xinhua_orders" (
    "order_no" VARCHAR(120) NOT NULL,
    "intent_busi_state" INTEGER NOT NULL,
    "collector_xinhua_user_id" VARCHAR(120) NOT NULL,
    "collector_employee_id" INTEGER NOT NULL,
    "appointment_operator_name" TEXT,
    "appointment_operator_login_name" TEXT,
    "appointment_operated_at" TIMESTAMP(0) WITHOUT TIME ZONE,
    "completion_operator_name" TEXT,
    "completion_operator_login_name" TEXT,
    "completion_operated_at" TIMESTAMP(0) WITHOUT TIME ZONE,
    "list_json" JSONB NOT NULL,
    "detail_json" JSONB NOT NULL,
    "operation_logs" JSONB NOT NULL,
    "first_seen_at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL,
    "last_seen_at" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL,

    CONSTRAINT "xinhua_orders_pkey" PRIMARY KEY ("order_no")
);

CREATE INDEX "xinhua_orders_collector_employee_id_idx" ON "xinhua_orders"("collector_employee_id");
CREATE INDEX "xinhua_orders_intent_busi_state_last_seen_at_idx" ON "xinhua_orders"("intent_busi_state", "last_seen_at");

ALTER TABLE "xinhua_orders" ADD CONSTRAINT "xinhua_orders_collector_employee_id_fkey"
    FOREIGN KEY ("collector_employee_id") REFERENCES "employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
