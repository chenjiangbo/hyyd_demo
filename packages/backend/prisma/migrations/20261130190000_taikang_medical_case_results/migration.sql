CREATE TABLE taikang_medical_case_results (
  order_no VARCHAR(64) PRIMARY KEY REFERENCES taikang_medical_initialization_jobs(order_no),
  processing_version VARCHAR(32) NOT NULL,
  source_fingerprint VARCHAR(64) NOT NULL,
  structured_data JSONB NOT NULL,
  raw_model_data JSONB NOT NULL,
  ocr_sources JSONB NOT NULL,
  model_name TEXT NOT NULL,
  model_usage JSONB NOT NULL,
  created_at TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'),
  updated_at TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
);
