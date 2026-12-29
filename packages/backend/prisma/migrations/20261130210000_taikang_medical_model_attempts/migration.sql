CREATE TABLE taikang_medical_model_attempts (
  id BIGSERIAL PRIMARY KEY,
  order_no VARCHAR(64) NOT NULL REFERENCES taikang_medical_initialization_jobs(order_no),
  processing_version VARCHAR(32) NOT NULL,
  source_fingerprint VARCHAR(64) NOT NULL,
  raw_response JSONB NOT NULL,
  created_at TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
);
CREATE INDEX taikang_medical_model_attempts_order_idx ON taikang_medical_model_attempts(order_no, created_at);
