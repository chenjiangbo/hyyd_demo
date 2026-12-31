BEGIN;

ALTER TABLE taikang_huanyu_channel_mappings
  DROP CONSTRAINT IF EXISTS taikang_huanyu_channel_mappings_business_key_check,
  ADD CONSTRAINT taikang_huanyu_channel_mappings_business_key_check
    CHECK (business_key IN (
      'green_pass', 'register_assist', 'pingan', 'pingan_health_consult', 'pingan_health_medical', 'dajia_pension', 'aia'
    ));

INSERT INTO taikang_huanyu_channel_mappings (business_key, business_name)
VALUES ('aia', '友邦')
ON CONFLICT (business_key) DO NOTHING;

COMMIT;
