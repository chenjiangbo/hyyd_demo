CREATE TABLE taikang_medical_ocr_cache (
  order_no VARCHAR(64) NOT NULL REFERENCES taikang_medical_initialization_jobs(order_no),
  image_id TEXT NOT NULL,
  content_sha256 VARCHAR(64) NOT NULL,
  model_requested TEXT NOT NULL,
  ocr_result JSONB NOT NULL,
  created_at TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai'),
  PRIMARY KEY (order_no, image_id, content_sha256, model_requested)
);
