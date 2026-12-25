BEGIN;

ALTER TABLE taikang_huanyu_channel_mappings
  DROP CONSTRAINT IF EXISTS taikang_huanyu_channel_mappings_business_key_check,
  ADD CONSTRAINT taikang_huanyu_channel_mappings_business_key_check
    CHECK (business_key IN (
      'green_pass', 'register_assist', 'pingan', 'pingan_health_consult', 'pingan_health_medical', 'dajia_pension'
    ));

INSERT INTO taikang_huanyu_channel_mappings (
  business_key, business_name, huanyu_channel_id, huanyu_channel_name, enabled
) VALUES (
  'dajia_pension', '大家养老', '0012', '大家养老', TRUE
)
ON CONFLICT (business_key) DO NOTHING;

COMMIT;
