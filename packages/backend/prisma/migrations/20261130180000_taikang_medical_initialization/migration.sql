CREATE TABLE taikang_medical_initialization_jobs (
  order_no VARCHAR(64) PRIMARY KEY,
  processing_version VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  source_fingerprint VARCHAR(64),
  summary TEXT,
  expected_previous TEXT,
  unconfirmed_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'),
  CONSTRAINT taikang_medical_initialization_jobs_status_check CHECK (status IN ('pending', 'prepared', 'success', 'failed', 'review'))
);
