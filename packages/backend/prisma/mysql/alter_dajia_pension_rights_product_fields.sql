-- 在已有报备表的 ABI MySQL 业务库执行。
SET NAMES utf8mb4;

SET @dajia_package_name_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dajia_pension_rights' AND COLUMN_NAME = 'package_name'),
  'DO 0',
  'ALTER TABLE dajia_pension_rights ADD COLUMN package_name VARCHAR(128) NULL AFTER package_code'
);
PREPARE dajia_add_package_name FROM @dajia_package_name_ddl;
EXECUTE dajia_add_package_name;
DEALLOCATE PREPARE dajia_add_package_name;

SET @dajia_contract_items_ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dajia_pension_rights' AND COLUMN_NAME = 'contract_calculation_items'),
  'DO 0',
  'ALTER TABLE dajia_pension_rights ADD COLUMN contract_calculation_items VARCHAR(255) NULL AFTER package_name'
);
PREPARE dajia_add_contract_items FROM @dajia_contract_items_ddl;
EXECUTE dajia_add_contract_items;
DEALLOCATE PREPARE dajia_add_contract_items;

UPDATE dajia_pension_rights AS r
JOIN (
  SELECT 'QYCP001001' AS package_code, '重疾绿通-1 次/年' AS package_name, '重疾绿通服务包' AS contract_calculation_items
  UNION ALL SELECT 'QYCP001002', '对症预约-1 次/年', '普通门诊绿通 （指定医生）'
  UNION ALL SELECT 'QYCP001003', '预约挂号-1 次/年', '普通门诊绿通 （不指定医生）'
  UNION ALL SELECT 'QYCP001004', '预约挂号-2 次/年', '普通门诊绿通 （不指定医生）'
  UNION ALL SELECT 'QYCP001005', '预约挂号-3 次/年', '普通门诊绿通 （不指定医生）'
  UNION ALL SELECT 'QYCP001006', '陪诊服务-1 次/年', '陪诊服务'
  UNION ALL SELECT 'QYCP001007', '检查加急-1 次/年', '检查加急'
  UNION ALL SELECT 'QYCP002001', '畅医无忧服务包', '普通门诊绿通 （指定医生）,检查加急,远程会诊'
) AS p ON r.package_code = p.package_code
SET r.package_name = COALESCE(r.package_name, p.package_name),
    r.contract_calculation_items = COALESCE(r.contract_calculation_items, p.contract_calculation_items)
WHERE r.package_name IS NULL OR r.contract_calculation_items IS NULL;
