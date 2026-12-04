BEGIN;
ALTER TABLE taikang_huanyu_channel_mappings DROP CONSTRAINT IF EXISTS taikang_huanyu_channel_mappings_business_key_check;
ALTER TABLE taikang_huanyu_channel_mappings ADD CONSTRAINT taikang_huanyu_channel_mappings_business_key_check
  CHECK (business_key IN ('green_pass', 'register_assist', 'pingan', 'pingan_health_consult', 'pingan_health_medical'));

INSERT INTO taikang_huanyu_channel_mappings (business_key, business_name)
VALUES ('pingan_health_consult', '平安健康险二诊／检查'),
       ('pingan_health_medical', '平安健康险门诊／住院')
ON CONFLICT (business_key) DO NOTHING;

CREATE TABLE pingan_health_abi_jobs (
  pah_order_no VARCHAR(120) PRIMARY KEY REFERENCES pingan_health_orders(pah_order_no) ON DELETE CASCADE,
  candidate_ddbh VARCHAR(50) NOT NULL UNIQUE,
  state VARCHAR(20) NOT NULL DEFAULT 'pending',
  abi_order_no VARCHAR(50),
  note TEXT,
  lease_id UUID,
  next_attempt_at TIMESTAMP WITHOUT TIME ZONE NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')
);
CREATE INDEX pingan_health_abi_jobs_pending_idx ON pingan_health_abi_jobs(next_attempt_at) WHERE state='pending';
COMMIT;
