-- 停止对该表写入后，在远程 MySQL 选中目标业务库执行。
-- 如存在历史报备，本脚本仅提示，保留原表和密文，需先转换数据。
SET @dajia_change_sql = IF(
  EXISTS(SELECT 1 FROM dajia_pension_rights LIMIT 1),
  'SELECT ''Skipped: existing encrypted rights must be converted first'' AS migration_result',
  'ALTER TABLE dajia_pension_rights
     DROP COLUMN id_card_no_enc,
     DROP COLUMN customer_name_enc,
     DROP COLUMN customer_phone_enc,
     ADD COLUMN id_card_no VARCHAR(64) NOT NULL AFTER id_card_type,
     ADD COLUMN customer_name VARCHAR(80) NULL AFTER id_card_no,
     ADD COLUMN customer_phone VARCHAR(21) NULL AFTER customer_name'
);
PREPARE dajia_change FROM @dajia_change_sql;
EXECUTE dajia_change;
DEALLOCATE PREPARE dajia_change;
SET @dajia_change_sql = NULL;

SHOW COLUMNS FROM dajia_pension_rights;

